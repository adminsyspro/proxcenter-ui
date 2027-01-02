import { NextResponse } from "next/server"
import { secureNotesAllowed, secureNotesDenied } from "@/lib/secureNotes/access"
import { splitSecureBlock } from "@/lib/secureNotes/block"
import { descriptionProblem, keepSecureBlock } from "@/lib/secureNotes/configBody"
import { keyChangedResponse, sealedWithCurrentKey } from "@/lib/secureNotes/currentKey"
import { licenseExcludedResponse } from "@/lib/api/response"

import { pveFetch } from "@/lib/proxmox/client"
import { invalidateGuestDiskTotal } from "@/lib/inventory/guestDiskTotals"
import { writeGuestConfig, type GuestConfigWriteResult } from "@/lib/proxmox/guestConfigWrite"
import { mergeMemoryProperty } from "@/lib/proxmox/memoryProperty"
import { mergeTagChange, splitTags } from "@/lib/proxmox/tagAccess"
import { enforceGuestTagAccess } from "@/lib/proxmox/tagAccessServer"
import { zoneTagsBusy, zoneTagsHeld } from "@/lib/microseg/zoneTags"
import { isVmConfigNotFoundError, locateVmOrMissing, type GuestType } from "@/lib/proxmox/locateVm"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, checkPermissions, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { sensitiveNicPermissions, hasNicMutation, hasNicRevert, NicConfigError } from "@/lib/rbac/nicPermissions"
import { classifyConfigBody } from "@/lib/rbac/configClassifier"
import { isOpticalDrive } from "@/lib/proxmox/cdrom"
import { getCurrentTenantId } from "@/lib/tenant"
import { resolveVdcForTenant, checkAndReserveVdcQuota } from "@/lib/vdc/quota"
import { releaseWhenTaskStops } from "@/lib/gpu/vdcPending"
import { hostpciEntries } from "@/lib/gpu/quota"
import { gpuAddRefusal, heldHostpci, tenantAddsGpu } from "@/lib/gpu/vdcGuard"
import { checkTenantGuestScope } from "@/lib/vdc/guestScope"
import { provisioningState } from "@/lib/vdc/guestProvisioning"
import { parseGuestTarget } from "@/lib/vdc/guestGuard"
import { cpuPatches, validateContainerCpuAgainstPolicy, validateCpuAgainstPolicy, parseCpuProperty, loadCpuCapabilitiesIfNeeded } from "@/lib/vdc/computePolicy"
import { enforceTenantDrives, meterImportRefs, DriveScopeError } from "@/lib/vdc/driveGuard"
import { cicustomRefusal, foreignVolumeRefusal } from "@/lib/proxmox/volumeOwnership"
import { getAllowedNetworksForTenant, validateNetAgainstScope } from "@/lib/vdc/vnets"
import { NicFirewallLockedError, pinVdcNicFirewall } from "@/lib/vdc/nicFirewall"
import { comparableNics, limitWrittenNics, nativeVlanChanges, readBridgeFacts } from "@/lib/vdc/nativeVlan"
import { normalizeConfigIdLists } from "@/lib/proxmox/configIdList"
import { syncIpamForVmConfig, IpamHintUnavailableError, IpamExhaustedError } from "@/lib/vdc/ipamSync"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { quotaUnverifiableResponse } from "@/lib/vdc/quotaHttp"
import { computeDemand, GuestDemandError } from "@/lib/vdc/guestDemand"

export const runtime = "nodejs"

const ALLOWED_TYPES = new Set(["qemu", "lxc"])

// Champs autorisés pour la modification (QEMU)
const ALLOWED_QEMU_FIELDS = new Set([
  // Basic
  'name', 'description', 'tags', 'onboot', 'protection', 'startup',

  // CPU
  'cores', 'sockets', 'cpu', 'vcpus', 'cpulimit', 'cpuunits', 'numa',

  // Memory
  'memory', 'balloon', 'shares',

  // Boot
  'boot', 'bootdisk', 'bios', 'machine',

  // Agent
  'agent',

  // Hardware
  'scsihw', 'vga',

  // Options
  'ostype', 'hotplug', 'tablet', 'localtime', 'freeze', 'kvm', 'acpi',
  // Options the Options tab edits too (roadmap#201): RTC start date and the
  // hibernation state storage. SPICE enhancements and AMD SEV stay out: PVE
  // lets root@pam alone set them, never the API token a connection uses.
  'startdate', 'vmstatestorage',

  // Args
  'args',

  // Cloud-Init
  'ciuser', 'cipassword', 'sshkeys', 'nameserver', 'searchdomain', 'citype', 'cicustom',

  // Delete (pour supprimer des options)
  'delete',

  // Revert pending changes (comma-separated config keys to undo)
  'revert',
])

/** The keys that size a guest's CPU and RAM. */
const SIZING_KEYS = ['cores', 'sockets', 'vcpus', 'memory']

// Champs autorisés pour LXC
const ALLOWED_LXC_FIELDS = new Set([
  'hostname', 'description', 'tags', 'onboot', 'protection', 'startup',
  'cores', 'cpulimit', 'cpuunits',
  'memory', 'swap',
  // `unprivileged` is deliberately NOT here: a tenant's container is forced
  // unprivileged at creation and must not be flipped to privileged later.
  'features',
  'delete',
  'revert',
])

/**
 * Whether `key` is actually forwarded to PVE for this guest type. Type-aware
 * on purpose: qemu keeps every field this route has ever forwarded (disks,
 * PCI/USB passthrough, cloud-init IP configs, ...); lxc forwards only its
 * own field set plus net/unused (rootfs and mpN are NOT in this route's
 * forwarding set, matching this route's pre-existing lxc behaviour).
 *
 * This is the single source of truth the drive guard and the formData
 * builder both consult, so the two can never drift again: a key the guard
 * validates/meters but this route silently drops (or vice versa) is exactly
 * the class of bug this predicate closes.
 */
function isForwardedConfigKey(key: string, type: 'qemu' | 'lxc'): boolean {
  if (type === 'lxc') {
    return ALLOWED_LXC_FIELDS.has(key) || /^net\d+$/.test(key) || /^unused\d+$/.test(key)
  }
  return ALLOWED_QEMU_FIELDS.has(key) ||
    /^net\d+$/.test(key) ||        // net0, net1, etc.
    /^(scsi|virtio|ide|sata)\d+$/.test(key) || // disques
    /^unused\d+$/.test(key) ||     // unused disks
    /^hostpci\d+$/.test(key) ||    // PCI passthrough
    /^usb\d+$/.test(key) ||        // USB passthrough
    /^ipconfig\d+$/.test(key) ||   // Cloud-Init IP configs
    /^efidisk\d+$/.test(key) ||    // EFI disk
    /^tpmstate\d+$/.test(key) ||   // TPM state
    /^serial\d+$/.test(key) ||     // Serial ports
    /^audio\d+$/.test(key) ||      // Audio device
    key === 'rng0'                 // VirtIO RNG
}

// GET: Récupérer la configuration de la VM
async function getHandler(
  req: Request,
  ctx: { params: Promise<{ id: string; type: string; node: string; vmid: string }> }
) {
  try {
    const { id, type, node, vmid } = await ctx.params

    if (!ALLOWED_TYPES.has(type)) {
      return NextResponse.json({ error: "Invalid type" }, { status: 400 })
    }
    // node and vmid are interpolated into the PVE path below: hostname and digits only.
    const target = parseGuestTarget({ type, node, vmid })
    if (!target.ok) return target.response

    // RBAC: Check vm.view permission
    const resourceId = buildVmResourceId(id, node, type, vmid)
    const denied = await checkPermission(PERMISSIONS.VM_VIEW, "vm", resourceId)

    if (denied) return denied

    const conn = await getConnectionById(id)
    const tenantId = await getCurrentTenantId()
    const scopeDenied = await checkTenantGuestScope(tenantId, conn, id, type, node, vmid, true)
    if (scopeDenied) return scopeDenied

    // Resolve via the original node first; on "config does not exist"
    // (post-intra-cluster-migration, source .conf already removed by PVE),
    // re-resolve the VM's current node via /cluster/resources and retry.
    let resolvedNode = node
    let movedTo: string | null = null
    let configEffective: any
    try {
      configEffective = await pveFetch<any>(
        conn,
        `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config`,
        { method: "GET" }
      )
    } catch (err: any) {
      if (!isVmConfigNotFoundError(err)) throw err
      const located = await locateVmOrMissing(conn, vmid, type as GuestType).catch(() => null)
      if (located === "missing") return NextResponse.json({ error: "Guest not found" }, { status: 404 })
      if (!located || located.node === node) throw err
      const destinationDenied = await checkPermission(PERMISSIONS.VM_VIEW, "vm", buildVmResourceId(id, located.node, type, vmid))
      if (destinationDenied) return destinationDenied
      const destinationScopeDenied = await checkTenantGuestScope(tenantId, conn, id, type, located.node, vmid)
      if (destinationScopeDenied) return destinationScopeDenied
      resolvedNode = located.node
      movedTo = located.node
      configEffective = await pveFetch<any>(
        conn,
        `/nodes/${encodeURIComponent(resolvedNode)}/${type}/${encodeURIComponent(vmid)}/config`,
        { method: "GET" }
      )
    }
    const configCurrent = await pveFetch<any>(
      conn,
      `/nodes/${encodeURIComponent(resolvedNode)}/${type}/${encodeURIComponent(vmid)}/config?current=1`,
      { method: "GET" }
    ).catch(() => null)

    // Secure notes (#1596): the encrypted block of the description goes only
    // to a session holding vm.notes.secure on the guest, as on the notes
    // route. Asked only when the guest has a block.
    const configs = [configEffective, configCurrent].filter(c => typeof c?.description === 'string')
    if (
      configs.some(c => splitSecureBlock(c.description).block !== null) &&
      !(await secureNotesAllowed(buildVmResourceId(id, resolvedNode, type, vmid)))
    ) {
      for (const config of configs) {
        const { content } = splitSecureBlock(config.description)
        if (content) config.description = content
        else delete config.description
      }
    }

    // Calculer les pending changes (différence entre effective et current)
    // = changements qui nécessitent un reboot pour prendre effet
    const pending: Record<string, any> = {}

    if (configCurrent) {
      const skipKeys = new Set(['digest', 'pending'])

      for (const key of Object.keys(configEffective)) {
        if (skipKeys.has(key)) continue
        if (configEffective[key] !== configCurrent[key] && configEffective[key] !== undefined) {
          pending[key] = configEffective[key]
        }
      }
    }

    // Retourner la config effective (inclut les dernières modifications)
    // avec les pending pour indiquer ce qui nécessite un reboot
    const result = {
      ...configEffective,
      pending: Object.keys(pending).length > 0 ? pending : undefined
    }

    // A clone still finishing its IPAM, QoS or HA steps says so (roadmap#265).
    const provisioning = provisioningState(id, vmid)
    return NextResponse.json({ data: result, movedTo, ...(provisioning ? { provisioning } : {}) })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

// PUT: Mettre à jour la configuration de la VM
async function putHandler(
  req: Request,
  ctx: { params: Promise<{ id: string; type: string; node: string; vmid: string }> }
) {
  // What this change draws on the vDC quota, held until PVE has written it.
  const reserved: Array<() => void> = []
  let releaseQuota = () => reserved.forEach(release => release())
  try {
    const { id, type, node, vmid } = await ctx.params

    if (!ALLOWED_TYPES.has(type)) {
      return NextResponse.json({ error: "Invalid type" }, { status: 400 })
    }
    const target = parseGuestTarget({ type, node, vmid })
    if (!target.ok) return target.response

    // Gate on vm.view before any PVE traffic so an unauthorized caller
    // cannot probe guest existence through error responses.
    const resourceId = buildVmResourceId(id, node, type, vmid)
    const viewDenied = await checkPermission(PERMISSIONS.VM_VIEW, "vm", resourceId)
    if (viewDenied) return viewDenied

    const body = await req.json().catch(() => null)

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    }

    const requestedDigest = body.digest
    const baseTags = body.baseTags
    const conn = await getConnectionById(id)
    const tenantId = await getCurrentTenantId()
    const scopeDenied = await checkTenantGuestScope(tenantId, conn, id, type, node, vmid)
    if (scopeDenied) return scopeDenied

    // Asked before the tags are read: they may be those of a rollback in progress.
    const tagsBusy = zoneTagsHeld(id, vmid)

    // Fetch current config once — reused by the classifier (NIC link-only
    // detection), the quota check (CPU/RAM deltas) and the IPAM sync.
    const currentConfig = await pveFetch<any>(
      conn,
      `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config`
    )

    // Type-aware admission: drop any key this route will never forward to
    // PVE BEFORE classification so non-forwarded keys don't inflate the
    // required permission set.
    for (const key of Object.keys(body)) {
      if (!isForwardedConfigKey(key, type as 'qemu' | 'lxc')) delete body[key]
    }
    // delete/revert in the one spelling every check below reads (#1539).
    const listError = normalizeConfigIdLists(body)
    if (listError) return NextResponse.json({ error: listError }, { status: 400 })
    // Tags sent with the list the editor was showing: apply what the user
    // changed to the tags the guest has now, not the whole list (#1630).
    let mergedTags: string[] | undefined
    if (baseTags !== undefined) {
      const deleted = typeof body.delete === 'string' ? body.delete.split(',') : []
      if (typeof baseTags !== 'string' || typeof body.tags !== 'string' || deleted.includes('tags')) {
        return NextResponse.json({ error: 'baseTags must be a tag list sent with tags' }, { status: 400 })
      }
      mergedTags = mergeTagChange(currentConfig?.tags, baseTags, body.tags)
      if (mergedTags.length > 0) {
        body.tags = mergedTags.join(';')
      } else {
        // PVE ignores an empty string: the last tag goes by deleting the key.
        delete body.tags
        body.delete = [...deleted, 'tags'].join(',')
      }
    }
    // Secure notes (#1596): the description checked below is the one written.
    const descriptionError = descriptionProblem(body)
    if (descriptionError) return NextResponse.json({ error: descriptionError }, { status: 400 })

    // Secure notes (#1596): a description written without the guest's
    // encrypted block keeps it; bringing another block takes vm.notes.secure,
    // in a session (an API token has no passphrase), and a block sealed with
    // the tenant's current key.
    if (keepSecureBlock(body, typeof currentConfig?.description === 'string' ? currentConfig.description : '').changesBlock) {
      if (!(await secureNotesAllowed(resourceId))) return secureNotesDenied()
      if (!(await sealedWithCurrentKey(splitSecureBlock(body.description).block ?? ''))) return keyChangedResponse()
    }

    // ── Fine-grained RBAC ──
    // Classify every body key into its sub-right (vm.config.media, .nic,
    // .nic.link, .hardware, .boot) and check the union. Tenant MAC and VLAN
    // changes add explicit rights that broad vm.config / vm.config.nic cannot grant.
    let runningConfig: Record<string, unknown> | undefined
    if (tenantId !== 'default' && typeof body.revert === 'string' && body.revert) {
      runningConfig = await pveFetch<Record<string, unknown>>(conn,
        `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config?current=1`)
      if (currentConfig.digest && runningConfig.digest !== currentConfig.digest) {
        return NextResponse.json({ error: 'VM configuration changed; reload before saving' }, { status: 409 })
      }
    }
    // The networks of the vDC and what the node says of their bridges, read
    // when a NIC is written: ProxCenter's own native VLAN tag is no VLAN change.
    const writesNic = hasNicRevert(body) || Object.keys(body).some(key => /^net\d+$/.test(key))
    const allowedNetworks = writesNic ? await getAllowedNetworksForTenant(tenantId, id) : null
    const bridgeFacts = await readBridgeFacts(conn, node, [body, currentConfig ?? {}, runningConfig ?? {}], allowedNetworks)
    const comparable = (config: Record<string, unknown>) =>
      allowedNetworks ? comparableNics(config, allowedNetworks, bridgeFacts) : config
    const requiredPerms = classifyConfigBody(body, currentConfig)
    if (tenantId !== 'default') {
      const nicPerms = sensitiveNicPermissions(comparable(body), comparable(currentConfig), runningConfig && comparable(runningConfig))
      for (const permission of nicPerms) requiredPerms.add(permission)
    }
    let denied = requiredPerms.size > 0
      ? await checkPermissions([...requiredPerms], "vm", resourceId)
      : await checkPermission(PERMISSIONS.VM_CONFIG, "vm", resourceId)

    // Hardware operators retain access to their existing optical drives;
    // a media-only grant never satisfies any other required hardware right.
    if (denied && requiredPerms.has(PERMISSIONS.VM_CONFIG_MEDIA)) {
      const hardwarePerms = new Set(requiredPerms)
      hardwarePerms.delete(PERMISSIONS.VM_CONFIG_MEDIA)
      hardwarePerms.add(PERMISSIONS.VM_CONFIG_HARDWARE)
      denied = await checkPermissions([...hardwarePerms], "vm", resourceId)
    }
    if (denied) return denied

    // Datacenter User Tag Access / Registered Tags (#1208): PVE never applies
    // them to the connection's own credentials, so they are checked here.
    const deletesTags = typeof body.delete === 'string' && body.delete.split(',').some((k: string) => k.trim() === 'tags')
    if (body.tags !== undefined || deletesTags) {
      if (tagsBusy || zoneTagsHeld(id, vmid)) return zoneTagsBusy()
      const tagDenied = await enforceGuestTagAccess({
        connId: id, conn, oldTags: currentConfig?.tags, newTags: deletesTags ? '' : body.tags,
      })
      if (tagDenied) return tagDenied
    }
    // A tag change that changes nothing here (a tag added to several guests,
    // some of which have it): no write, so Proxmox is left alone (#1630).
    const onlyTags = Object.keys(body).every(key => key === 'tags' || (key === 'delete' && body.delete === 'tags'))
    if (mergedTags && onlyTags && mergedTags.join(';') === splitTags(currentConfig?.tags).join(';')) {
      return NextResponse.json({ data: null, success: true, tags: mergedTags })
    }

    // Only a slot that carries, or would carry, an optical drive is bound to
    // the PVE digest: the media decision above was taken on that generation.
    // Ordinary data disk edits keep their last-writer-wins behaviour.
    const touchesOpticalDrive = (keys: string[]) => keys.some(key =>
      /^(ide|sata|scsi)\d+$/.test(key) && (isOpticalDrive(currentConfig?.[key]) || isOpticalDrive(body[key])))
    const hasOpticalDriveMutation = type === 'qemu' && (
      touchesOpticalDrive(Object.keys(body)) ||
      [body.delete, body.revert].some(value => typeof value === 'string' && touchesOpticalDrive(value.split(',').map((key: string) => key.trim())))
    )
    if (hasOpticalDriveMutation && requestedDigest !== undefined) {
      if (typeof requestedDigest !== 'string' || !requestedDigest) {
        return NextResponse.json({ error: 'Invalid configuration digest' }, { status: 400 })
      }
      if (currentConfig?.digest && requestedDigest !== currentConfig.digest) {
        return NextResponse.json({ error: 'VM configuration changed; reload before saving' }, { status: 409 })
      }
    }

    // ── vDC Quota Check (CPU/RAM increases) ──
    let vdcInfo: Awaited<ReturnType<typeof resolveVdcForTenant>> = null
    // The size was counted from the config read above: PVE writes on that one only.
    let sized = false
    try {
      vdcInfo = await resolveVdcForTenant(tenantId, id, node)

      // vDC compute policy (#893): a tenant may only move the CPU model
      // inside the allowed set and may not touch NUMA / flags / limit /
      // units when the advanced switch is off. Keeping the current model
      // (e.g. one a provider template shipped with) always passes.
      if (vdcInfo && type === 'qemu') {
        for (const patch of cpuPatches(body, runningConfig)) {
          const verdict = validateCpuAgainstPolicy(vdcInfo.computePolicy, patch, {
            clusterCapabilities: await loadCpuCapabilitiesIfNeeded(vdcInfo.computePolicy, patch, () =>
              pveFetch<any[]>(conn, `/nodes/${encodeURIComponent(node)}/capabilities/qemu/cpu`),
            ),
            currentModel: parseCpuProperty(String(currentConfig?.cpu ?? '')).model || null,
          })
          if (verdict.ok === false) return NextResponse.json({ error: verdict.error }, { status: 400 })
        }
      }
      if (vdcInfo && type === 'lxc') {
        const verdict = validateContainerCpuAgainstPolicy(vdcInfo.computePolicy, body)
        if (verdict.ok === false) return NextResponse.json({ error: verdict.error }, { status: 400 })
      }

      const keysOf = (list: unknown) => new Set(typeof list === 'string' ? list.split(',').map(k => k.trim()) : [])
      const removed = keysOf(body.delete)
      const reverted = keysOf(body.revert)
      if (vdcInfo && SIZING_KEYS.some(key => body[key] != null || removed.has(key) || reverted.has(key))) {
        sized = true
        const guestType = type as 'qemu' | 'lxc'
        const next = { ...currentConfig }
        for (const key of SIZING_KEYS) {
          if (body[key] != null) next[key] = body[key]
          else if (removed.has(key)) delete next[key]
          else if (reverted.has(key)) next[key] = runningConfig?.[key]
        }
        const wanted = computeDemand(guestType, next)
        if (removed.has('cores') && wanted.vcpus === null && vdcInfo.quota?.maxVcpus != null) {
          return NextResponse.json({ error: 'A container keeps a CPU count (cores) in a vDC that limits its vCPUs.' }, { status: 400 })
        }
        // The growth is worked out from what the guest holds, a change still
        // pending included. A decrease draws nothing.
        const quotaCheck = await checkAndReserveVdcQuota(id, vdcInfo.poolName, vdcInfo.quota, { type: 'config', target: wanted }, undefined, node, vmid)
        reserved.push(quotaCheck.release)
        if (!quotaCheck.allowed) {
          return NextResponse.json({ error: 'Quota exceeded', violations: quotaCheck.violations }, { status: 409 })
        }
      }

      // GPUs (#672): a vDC tenant gets a GPU from the GPU section of its vDC,
      // which draws on the contingent, never through the hardware dialog or
      // the API. Removals and unchanged entries are always allowed. The config
      // read above holds pending values only: a slot whose GPU the VM still
      // runs (removal pending) or takes at its next start is read from
      // /pending, one more GET only when a hostpciN is written. Any write
      // over such a slot would drop that GPU from the contingent count.
      if (vdcInfo && type === 'qemu') {
        const written = Object.fromEntries(
          Object.entries(hostpciEntries(body)).filter(([k, v]) => v !== undefined && v !== null && v !== '' && String(v) !== String(currentConfig?.[k] ?? '')),
        )
        if (Object.keys(written).length > 0) {
          const previous = Object.fromEntries(Object.keys(written).filter(k => currentConfig?.[k] !== undefined).map(k => [k, currentConfig[k]]))
          const held = await heldHostpci(conn, node, vmid)
          const gpuRefused = gpuAddRefusal(held ? await tenantAddsGpu(id, node, written, previous, held) : 'unknown')
          if (gpuRefused) return gpuRefused
        }
      }
    } catch (e: any) {
      if (e instanceof GuestDemandError) return NextResponse.json({ error: e.message }, { status: 400 })
      const unverifiable = quotaUnverifiableResponse(e)
      if (unverifiable) return unverifiable
      if (e?.message === 'NODE_NOT_AUTHORIZED') {
        return NextResponse.json({ error: 'This node is not authorized for your vDC' }, { status: 403 })
      }
      throw e
    }

    // The NIC firewall flag of a vDC guest is the provider's (#1539): the
    // tenant sees none of the rules it turns on or off.
    if (vdcInfo) {
      try {
        pinVdcNicFirewall(body, currentConfig ?? {}, runningConfig)
      } catch (e) {
        if (e instanceof NicFirewallLockedError) return NextResponse.json({ error: e.message }, { status: 403 })
        throw e
      }
    }

    // Phase 4b: enforce the network allow-list (bridge name + VLAN tag/trunks)
    const networkChanges = { ...body }
    if (runningConfig && typeof body.revert === 'string') {
      for (const key of body.revert.split(',').map((k: string) => k.trim())) {
        if (!/^net\d+$/.test(key) || !runningConfig[key]) continue
        networkChanges[key] = runningConfig[key]
        // Reverting a pending correction would open the NIC to every VLAN again.
        const opens = (config: Record<string, unknown>) =>
          allowedNetworks !== null && key in nativeVlanChanges({ [key]: config[key] }, allowedNetworks, bridgeFacts)
        if (opens(runningConfig) && !opens(currentConfig ?? {})) {
          return NextResponse.json({ error: `Interface ${key} is limited to the native VLAN of its bridge: this change cannot be reverted` }, { status: 403 })
        }
      }
    }
    if (allowedNetworks !== null) {
      for (const key of Object.keys(networkChanges)) {
        if (!/^net\d+$/.test(key)) continue
        const verdict = validateNetAgainstScope(String(networkChanges[key] || ""), allowedNetworks)
        if (verdict.ok === false) return NextResponse.json({ error: verdict.error }, { status: 403 })
      }
      const nicError = limitWrittenNics(body, allowedNetworks, bridgeFacts)
      if (nicError) return NextResponse.json({ error: nicError }, { status: 403 })
    }

    // Disk storage allow-list + storage-policy QoS stamping + quota metering
    // (pre-existing hole: disk keys used to flow verbatim to PVE).
    try {
      const drives = await enforceTenantDrives({ tenantId, connectionId: id, conn, node, type: type as 'qemu' | 'lxc', body, targetVmid: vmid, currentConfig, runningConfig })
      // The size of a disk is the one read next to this config, as a counted size.
      if (drives?.bindDigest) sized = true
      if (drives && vdcInfo) {
        // Import-from metering (Finding I2): PVE allocates a full-size
        // volume for scsiN: "gold:0,import-from=gold:vm-100-disk-0", so meter
        // the REAL source size rather than accept the tenant-declared zero.
        if (drives.importRefs.length > 0) {
          const imported = await meterImportRefs(conn, node, drives.importRefs)
          for (const [storage, mb] of Object.entries(imported.addStorageMbByStorage)) {
            drives.addStorageMbByStorage[storage] = (drives.addStorageMbByStorage[storage] ?? 0) + mb
          }
          drives.totalAddMb += imported.totalAddMb
        }
        if (drives.totalAddMb > 0) {
          const quotaCheck = await checkAndReserveVdcQuota(id, vdcInfo.poolName, vdcInfo.quota, {
            type: 'config',
            addStorageMb: drives.totalAddMb,
            addStorageMbByStorage: drives.addStorageMbByStorage,
          }, vdcInfo.storagePolicies, node, vmid)
          reserved.push(quotaCheck.release)
          if (!quotaCheck.allowed) {
            return NextResponse.json({ error: 'Quota exceeded', violations: quotaCheck.violations }, { status: 409 })
          }
        }
      }
    } catch (e: any) {
      const unverifiable = quotaUnverifiableResponse(e)
      if (unverifiable) return unverifiable
      if (e instanceof DriveScopeError) {
        return NextResponse.json({ error: e.message }, { status: e.status })
      }
      throw e
    }

    // An existing volume of another guest, attached or imported, needs the
    // hardware right on that guest: the right held on this one opens its own
    // disks only. Same for the storage a cicustom line reads its files from.
    const foreignDenied = await foreignVolumeRefusal({
      connectionId: id, conn, tenantId, type: type as 'qemu' | 'lxc', body, targetVmid: vmid, currentConfig,
    })
    if (foreignDenied) return foreignDenied
    if (body.cicustom !== undefined) {
      const cicustomDenied = await cicustomRefusal(id, body.cicustom)
      if (cicustomDenied) return cicustomDenied
    }

    // Sélectionner les champs autorisés selon le type
    const allowedFields = type === 'qemu' ? ALLOWED_QEMU_FIELDS : ALLOWED_LXC_FIELDS

    // Construire les données à envoyer à Proxmox
    const formData = new URLSearchParams()
    // Bind the authorization comparison to the exact PVE config generation.
    if ((hasNicMutation(body) || mergedTags || sized) && currentConfig?.digest) formData.set('digest', String(currentConfig.digest))
    
    for (const [key, value] of Object.entries(body)) {
      // body was already prefiltered to isForwardedConfigKey above; this
      // re-check is a harmless double filter kept so the two never drift.
      const isAllowed = isForwardedConfigKey(key, type as 'qemu' | 'lxc')

      if (isAllowed && value !== undefined && value !== null) {
        // PVE requires sshkeys to be URL-encoded inside the value (double-encoding)
        if (key === 'sshkeys') {
          formData.append(key, encodeURIComponent(String(value)))
        } else {
          formData.append(key, String(value))
        }
      }
    }

    if (formData.toString() === '') {
      return NextResponse.json({ error: "No valid fields to update" }, { status: 400 })
    }

    // Bind the permission decision to the device generation inspected above.
    // Keep a caller's matching digest; otherwise use PVE's current digest.
    if (hasOpticalDriveMutation && (requestedDigest || currentConfig?.digest)) {
      formData.set('digest', requestedDigest || String(currentConfig.digest))
    }

    // ── IPAM sync (qemu only) ──
    // Reconcile our IPAM DB with the netN/ipconfigN changes the user is
    // about to push. The helper handles the no-op case (no IPAM-managed
    // bridge involved) cheaply, so this is safe to call unconditionally.
    let ipamRollback: (() => Promise<void>) | null = null
    if (type === 'qemu') {
      const mergedMemory = mergeMemoryProperty(currentConfig?.memory, formData.get('memory'))

      if (mergedMemory) formData.set('memory', mergedMemory)

      const after = { ...currentConfig, ...body }
      try {
        const sync = await syncIpamForVmConfig({
          before: currentConfig,
          after,
          conn,
          connectionId: id,
          vmid: Number(vmid),
          hostname: typeof body.name === 'string' ? body.name : (currentConfig?.name ?? null),
        })
        ipamRollback = sync.rollback
        // Patch the PVE PUT body with any ipconfigN corrections the
        // allocator emitted (auto-pick, hint conflict resolution).
        for (const [k, v] of Object.entries(sync.bodyOverrides)) {
          formData.set(k, v)
        }
      } catch (err: any) {
        if (err instanceof IpamHintUnavailableError) {
          return NextResponse.json({ error: `IP unavailable: ${err.hint}` }, { status: 409 })
        }
        if (err instanceof IpamExhaustedError) {
          return NextResponse.json({ error: `Subnet is full — no free IP available` }, { status: 409 })
        }
        throw err
      }
    }

    // Proxmox: the write goes through PVE's asynchronous handler and we follow
    // the task it spawns, so a slow apply (memory hotplug unplugs one DIMM at a
    // time) can no longer abort on our side while PVE keeps working (#743).
    let write: GuestConfigWriteResult
    try {
      write = await writeGuestConfig({
        conn,
        type,
        node,
        vmid,
        body: formData.toString(),
      })
    } catch (err) {
      // PVE rejected the write, or its task ended on an error: undo the IPAM
      // mutations so the DB doesn't drift away from the unchanged qm config.
      if (ipamRollback) {
        try { await ipamRollback() } catch { /* tolerate */ }
      }
      // The config moved between our read and the write (the digest sent):
      // nothing was written, the caller can try again.
      if (formData.has('digest') && /checksum miss?match|detected modified configuration/i.test(err instanceof Error ? err.message : String(err))) {
        return NextResponse.json({ error: 'VM configuration changed; reload before saving' }, { status: 409 })
      }
      throw err
    }

    // A disk may have been added, detached or removed: the next inventory
    // fetch re-reads this guest's disk total instead of serving it cached (#938).
    invalidateGuestDiskTotal(id, type, vmid)

    // Audit
    const { audit } = await import("@/lib/audit")

    await audit({
      action: "update",
      category: type === 'lxc' ? 'containers' : 'vms',
      resourceType: type,
      resourceId: vmid,
      details: { node, connectionId: id, upid: write.upid, fields: Object.keys(body).filter(k => allowedFields.has(k) || /^net\d+$/.test(k) || /^(scsi|virtio|ide|sata)\d+$/.test(k) || /^efidisk\d+$/.test(k) || /^tpmstate\d+$/.test(k) || /^serial\d+$/.test(k) || /^hostpci\d+$/.test(k) || /^usb\d+$/.test(k) || /^audio\d+$/.test(k) || k === 'rng0') },
    })

    // The task outlived the budget we may hold the request for. Hand the caller
    // the UPID so it keeps following it instead of reporting a failed save.
    if (write.state === "running") {
      const { upid, node: taskNode } = write
      const release = releaseQuota
      releaseQuota = () => void releaseWhenTaskStops(conn, upid, taskNode, release).catch(() => undefined)
      return NextResponse.json(
        { data: write.upid, success: true, pending: true, upid: write.upid, node: write.node, tags: mergedTags },
        { status: 202 },
      )
    }

    return NextResponse.json({ data: write.upid, success: true, tags: mergedTags })
  } catch (e: any) {
    if (e instanceof NicConfigError) return NextResponse.json({ error: e.message }, { status: 400 })
    const excluded = licenseExcludedResponse(e)
    if (excluded) return excluded
    console.error("[PUT config] Error:", e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  } finally {
    releaseQuota()
  }
}

export const GET = withPublicApiGuard("vm-config-get", getHandler)
export const PUT = withAudit({ category: "vms", resourceType: "guest", resourceTypeParam: "type", resourceParam: "vmid" }, withPublicApiGuard("vm-config-update", putHandler))
