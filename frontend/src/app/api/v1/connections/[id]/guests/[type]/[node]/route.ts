import { NextResponse, after } from "next/server"
import { licenseExcludedResponse } from "@/lib/api/response"

import { pveFetch } from "@/lib/proxmox/client"
import { hostpciEntries } from "@/lib/gpu/quota"
import { gpuAddRefusal, tenantAddsGpu } from "@/lib/gpu/vdcGuard"
import { getConnectionById } from "@/lib/connections/getConnection"
import { refreshCachedGuests } from "@/lib/cache/guestSetRefresh"
import { checkPermission, getRequestGuestScopePerimeter, PERMISSIONS } from "@/lib/rbac"
import { enforceGuestTagAccess } from "@/lib/proxmox/tagAccessServer"
import { sensitiveNicPermissions, NicConfigError } from "@/lib/rbac/nicPermissions"
import { getCurrentTenantId } from "@/lib/tenant"
import { resolveVdcForTenant, checkAndReserveVdcQuota } from "@/lib/vdc/quota"
import { releaseWhenTaskStops } from "@/lib/gpu/vdcPending"
import { validateCpuAgainstPolicy, pickPolicyDefaultModel } from "@/lib/vdc/computePolicy"
import { getAllowedNetworksForTenant, validateNetAgainstScope, resolveSubnetForBridge, parseBridgeFromNet } from "@/lib/vdc/vnets"
import { generatePveMacAddress } from "@/lib/vdc/sdn"
import { pinVdcNicFirewall } from "@/lib/vdc/nicFirewall"
import { limitWrittenNics, readBridgeFacts } from "@/lib/vdc/nativeVlan"
import { allocateIpTracked, releaseIp, IpamExhaustedError, IpamHintUnavailableError } from "@/lib/vdc/ipam"
import { parseIpconfigLine, scanUsedIpsForSubnet, scannedToIntSet } from "@/lib/vdc/ipamScan"
import { parseCidr } from "@/lib/vdc/network"
import { checkVmidAgainstTenantRange } from "@/lib/tenant/vmidRange"
import { enforceTenantDrives, meterImportRefs, DriveScopeError } from "@/lib/vdc/driveGuard"
import { cicustomRefusal, foreignVolumeRefusal } from "@/lib/proxmox/volumeOwnership"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { quotaUnverifiableResponse } from "@/lib/vdc/quotaHttp"
import { computeDemand, GuestDemandError } from "@/lib/vdc/guestDemand"
import { vdcPlacementRefusal } from "@/lib/vdc/placement"

export const runtime = "nodejs"

/**
 * Sum the total size (in MB) of NEW disk allocations in a PVE create payload.
 * Matches qemu disk keys (scsi0, virtio0, ide0, sata0, efidisk0, tpmstate0)
 * and lxc mount points (rootfs, mp0..mp9). Size format `storage:<number>` is
 * GB for new allocations; entries whose value is a volid (e.g.
 * `storage:vm-100-disk-0`) are existing attaches and are skipped. CDROM/media
 * entries are ignored.
 */
function sumNewDiskStorageMb(body: Record<string, any>): number {
  const diskKeyRe = /^(scsi|virtio|ide|sata|efidisk|tpmstate)\d+$|^rootfs$|^mp\d+$/
  const sizeRe = /^[^:]+:(\d+(?:\.\d+)?)$/
  let totalMb = 0
  for (const [key, raw] of Object.entries(body || {})) {
    if (!diskKeyRe.test(key)) continue
    if (typeof raw !== 'string') continue
    if (/\bmedia=cdrom\b/.test(raw)) continue
    const [head] = raw.split(',')
    const m = sizeRe.exec(head)
    if (!m) continue
    const gb = Number.parseFloat(m[1])
    if (Number.isFinite(gb) && gb > 0) totalMb += Math.round(gb * 1024)
  }
  return totalMb
}

// POST /api/v1/connections/{id}/guests/{type}/{node}
// Create a new VM (qemu) or LXC container
const RESTORE_REFUSED = 'Restoring from a backup must go through the restore endpoint.'

/** True for a value PVE reads as a set flag (1, true, "1", "yes", "on"). */
function isSetFlag(value: unknown): boolean {
  return value === true || value === 1 || ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase())
}

/**
 * The 403 for a create call that is in fact a restore: `archive` on a VM,
 * `restore` or a backup volume as `ostemplate` on a container.
 */
function restoreThroughCreateRefusal(type: 'qemu' | 'lxc', body: Record<string, unknown>): NextResponse | null {
  const hasArchive = body.archive !== undefined && body.archive !== null && String(body.archive) !== ''
  const restoresContainer = type === 'lxc' && (
    isSetFlag(body.restore) || /^[^:]+:(?:.*\/)?backup\//.test(String(body.ostemplate ?? '')) || /(?:^|[:/])vzdump-/.test(String(body.ostemplate ?? ''))
  )

  return hasArchive || restoresContainer ? NextResponse.json({ error: RESTORE_REFUSED }, { status: 403 }) : null
}

const CONTAINER_TEMPLATE_RE = /^[A-Za-z][A-Za-z0-9._-]*:vztmpl\/[^/]+$/

/** A container is created from a template of a storage, nothing else. */
function containerTemplateRefusal(type: 'qemu' | 'lxc', body: Record<string, unknown>): NextResponse | null {
  if (type !== 'lxc' || body.ostemplate === undefined || body.ostemplate === null) return null

  return CONTAINER_TEMPLATE_RE.test(String(body.ostemplate))
    ? null
    : NextResponse.json({ error: 'ostemplate: expected a container template (storage:vztmpl/file).' }, { status: 400 })
}

async function handler(
  req: Request, 
  ctx: { params: Promise<{ id: string; type: string; node: string }> | { id: string; type: string; node: string } }
) {
  // Quota of the new guest (roadmap#265): reserved from the check until its
  // task ends, released here when the creation is not started.
  let releaseQuota: (() => void) | null = null
  try {
    const params = await Promise.resolve(ctx.params)
    const { id, type, node } = params as { id: string; type: string; node: string }

    if (!id || !type || !node) {
      return NextResponse.json({ error: "Missing required parameters" }, { status: 400 })
    }

    if (type !== 'qemu' && type !== 'lxc') {
      return NextResponse.json({ error: "Type must be 'qemu' or 'lxc'" }, { status: 400 })
    }

    // Flat-scoped creators (vm/tag/pool) never match a connection-scoped check
    // and used to 403 here, so the wizard failed on submit even once its
    // dropdowns were populated (issue #262). They come in through the
    // guest-derived perimeter, and the pool guard below keeps their new guest
    // inside their own scope.
    const denied = await checkPermission(PERMISSIONS.VM_CREATE, "connection", id)
    const perimeter = denied ? await getRequestGuestScopePerimeter(id, PERMISSIONS.VM_CREATE) : null

    if (denied && !(perimeter?.holdsPermission && perimeter.hasVisibleGuests)) return denied

    const conn = await getConnectionById(id)
    const body = await req.json()

    // Valider les champs requis
    if (!body.vmid) {
      return NextResponse.json({ error: "vmid is required" }, { status: 400 })
    }

    // Datacenter User Tag Access / Registered Tags (#1208), as PVE checks
    // them on create for its own users.
    const tagDenied = await enforceGuestTagAccess({ connId: id, conn, oldTags: '', newTags: body.tags })
    if (tagDenied) return tagDenied

    // Pool containment for flat-scoped creators: a guest created outside their
    // pools would be invisible to them the moment it exists. A single
    // accessible pool is applied implicitly, mirroring the vDC forcing below.
    if (perimeter?.restricted) {
      const requestedPool = typeof body.pool === 'string' ? body.pool.trim() : ''

      if (requestedPool) {
        if (!perimeter.pools.has(requestedPool)) {
          return NextResponse.json({ error: "Resource pool outside your scope" }, { status: 403 })
        }
      } else if (perimeter.pools.size === 1) {
        body.pool = [...perimeter.pools][0]
      } else {
        return NextResponse.json({ error: "A resource pool within your scope is required" }, { status: 400 })
      }
    }

    // PVE's create call also restores: a VM from `archive`, a container from
    // a backup handed as `ostemplate` (with `restore`). That path skips what
    // the restore route checks (vm.backup and backup.restore on the node, the
    // scope of the source backup), so a creator could rebuild any guest's
    // backup into a guest of its own. Every restore goes through the restore
    // route, whoever asks.
    const restoreRefused = restoreThroughCreateRefusal(type, body)
    if (restoreRefused) return restoreRefused
    const templateRefused = containerTemplateRefusal(type, body)
    if (templateRefused) return templateRefused

    // vDC quota enforcement
    const tenantId = await getCurrentTenantId()
    if (tenantId !== 'default') {
      for (const permission of sensitiveNicPermissions(body)) {
        const sensitiveDenied = await checkPermission(permission, 'vm', `${id}:${node}:${type}:${body.vmid}`)
        if (sensitiveDenied) return sensitiveDenied
      }
    }

    // MSP VMID range: enforced for NEW guests only (existing guests are
    // never retro-checked).
    const vmidRangeCheck = await checkVmidAgainstTenantRange(tenantId, Number(body.vmid))
    if (!vmidRangeCheck.ok) {
      return NextResponse.json({ error: vmidRangeCheck.error }, { status: vmidRangeCheck.status ?? 400 })
    }

    // Tenant disk storage scope + storage-policy QoS stamping (spec §5.3).
    // Runs unconditionally for iaas tenants, ahead of the vDC quota block
    // below, because the stamp must precede the PVE POST regardless of
    // whether a vDC quota is even configured, and the metered total feeds
    // the same checkVdcQuota call.
    // `cdrom` is PVE's alias of ide2, and the drive guard only reads disk
    // keys: folded here, a tenant's ISO goes through the library scope and
    // the ownership check like any CD/DVD line (#1171).
    if (type === 'qemu' && body.cdrom !== undefined) {
      if (body.ide2 !== undefined) {
        return NextResponse.json({ error: "cdrom and ide2 cannot both be set" }, { status: 400 })
      }
      const cdrom = String(body.cdrom)
      body.ide2 = /(^|,)media=/.test(cdrom) ? cdrom : `${cdrom},media=cdrom`
      delete body.cdrom
    }

    let drives: Awaited<ReturnType<typeof enforceTenantDrives>> = null
    // A GPU is refused with its own answer (the GPU section of the vDC), any
    // other device of the host by the option list below.
    if (type === 'qemu' && Object.keys(hostpciEntries(body)).length > 0) {
      const vdc = await resolveVdcForTenant(tenantId, id, node).catch(() => null)
      const gpuRefused = vdc && gpuAddRefusal(await tenantAddsGpu(id, node, hostpciEntries(body), {}))
      if (gpuRefused) return gpuRefused
    }

    try {
      drives = await enforceTenantDrives({ tenantId, connectionId: id, conn, node, type, body, targetVmid: String(body.vmid ?? ''), create: true })
    } catch (e: any) {
      if (e instanceof DriveScopeError) return NextResponse.json({ error: e.message }, { status: e.status })
      throw e
    }

    // An existing volume of another guest, attached or imported into the new
    // one, needs the hardware right on that guest; cicustom needs a right on
    // the storage it reads from. vDC tenants were already held to their own
    // guest above.
    const foreignDenied = await foreignVolumeRefusal({ connectionId: id, conn, tenantId, type, body, targetVmid: String(body.vmid ?? '') })
    if (foreignDenied) return foreignDenied
    if (type === 'qemu' && body.cicustom !== undefined) {
      const cicustomDenied = await cicustomRefusal(id, body.cicustom)
      if (cicustomDenied) return cicustomDenied
    }

    try {
      const vdcInfo = await resolveVdcForTenant(tenantId, id, node)

      if (vdcInfo) {
        // Blank VMs (#1171): a vDC that does not allow them deploys from the
        // template catalogue only, whatever client sends the request.
        if (type === 'qemu' && !vdcInfo.allowBlankVms) {
          return NextResponse.json({ error: 'This vDC does not allow blank VMs: deploy from the template catalogue.' }, { status: 403 })
        }

        // A privileged LXC maps container root (uid 0) to host root on the
        // shared node: a container-escape surface that reaches every tenant on
        // that node. Tenants only ever get unprivileged containers.
        if (type === 'lxc') {
          if (body.unprivileged !== undefined && String(body.unprivileged) !== '1') {
            return NextResponse.json({ error: 'Tenants may only create unprivileged containers.' }, { status: 403 })
          }
          body.unprivileged = 1
        }

        // vDC compute policy (#893): the model must sit inside the allowed
        // set and the advanced CPU options are refused when the switch is off.
        // A body without `cpu` would let PVE pick kvm64 behind the policy's
        // back, so the vDC default (or first allowed model) is injected.
        const policy = vdcInfo.computePolicy
        if (type === 'qemu' && policy) {
          const caps = policy.cpuModelMode === 'custom'
            ? await pveFetch<any[]>(conn, `/nodes/${encodeURIComponent(node)}/capabilities/qemu/cpu`).catch(() => undefined)
            : undefined
          if (body.cpu === undefined || body.cpu === null || String(body.cpu) === '') {
            const fallback = pickPolicyDefaultModel(policy, caps)
            if (fallback === null) {
              return NextResponse.json({ error: 'The vDC compute policy allows no CPU model on this cluster.' }, { status: 400 })
            }
            if (fallback) body.cpu = fallback
          }
          const verdict = validateCpuAgainstPolicy(policy, body, { clusterCapabilities: caps })
          if (verdict.ok === false) return NextResponse.json({ error: verdict.error }, { status: 400 })
        }

        // Import-from metering (Finding I2): PVE allocates a full-size
        // volume for scsiN: "gold:0,import-from=gold:vm-100-disk-0", so meter
        // the REAL source size rather than accept the tenant-declared zero.
        if (drives && drives.importRefs.length > 0) {
          const imported = await meterImportRefs(conn, node, drives.importRefs)
          for (const [storage, mb] of Object.entries(imported.addStorageMbByStorage)) {
            drives.addStorageMbByStorage[storage] = (drives.addStorageMbByStorage[storage] ?? 0) + mb
          }
          drives.totalAddMb += imported.totalAddMb
        }

        // GPUs (#672): a vDC tenant gets a GPU from the GPU section of its
        // vDC, which draws on the contingent, never with the create.
        if (type === 'qemu') {
          const gpuRefused = gpuAddRefusal(await tenantAddsGpu(id, node, hostpciEntries(body), {}))
          if (gpuRefused) return gpuRefused
        }

        // A vDC tenant does not choose its host (lib/vdc/placement): the node
        // it sends must still be able to take the guest. Checked before the
        // quota reserves anything.
        const placementDenied = await vdcPlacementRefusal(conn, node)
        if (placementDenied) return placementDenied

        // Estimate resources from body
        const demand = computeDemand(type, body)
        // Without a CPU count a container may use every CPU of its host: it
        // gets the one it is counted for.
        if (demand.vcpus === null && vdcInfo.quota?.maxVcpus != null) body.cores = 1
        const storageMb = drives ? drives.totalAddMb : sumNewDiskStorageMb(body)

        const quotaCheck = await checkAndReserveVdcQuota(id, vdcInfo.poolName, vdcInfo.quota, {
          type: 'create',
          addVcpus: demand.vcpus ?? 1,
          addRamMb: demand.ramMb,
          addStorageMb: storageMb,
          addStorageMbByStorage: drives?.addStorageMbByStorage,
          addVms: 1,
        }, vdcInfo.storagePolicies, node, String(body.vmid))
        releaseQuota = quotaCheck.release

        if (!quotaCheck.allowed) {
          return NextResponse.json({
            error: 'Quota exceeded',
            violations: quotaCheck.violations,
            currentUsage: quotaCheck.currentUsage,
          }, { status: 409 })
        }

        // Force pool assignment - inject into body before PVE call
        body.pool = vdcInfo.poolName

        // Every NIC of a vDC guest starts filtered: the flag is the
        // provider's, its policy applies through it (#1539).
        pinVdcNicFirewall(body, {})
      }
    } catch (e: any) {
      if (e instanceof GuestDemandError) return NextResponse.json({ error: e.message }, { status: 400 })
      if (e instanceof DriveScopeError) return NextResponse.json({ error: e.message }, { status: e.status })
      const unverifiable = quotaUnverifiableResponse(e)
      if (unverifiable) return unverifiable
      if (e?.message === 'NODE_NOT_AUTHORIZED') {
        return NextResponse.json({ error: 'This node is not authorized for your vDC' }, { status: 403 })
      }
      throw e
    }

    // Phase 4b: enforce the network allow-list (bridge name + VLAN tag/trunks)
    const allowedNetworks = await getAllowedNetworksForTenant(tenantId, id)
    if (allowedNetworks !== null) {
      for (const key of Object.keys(body || {})) {
        if (!/^net\d+$/.test(key)) continue
        const verdict = validateNetAgainstScope(String(body[key] || ""), allowedNetworks)
        if (verdict.ok === false) return NextResponse.json({ error: verdict.error }, { status: 403 })
      }
      // A NIC without a tag gets the native VLAN of a shared bridge, not all of them.
      const nicError = limitWrittenNics(body, allowedNetworks, await readBridgeFacts(conn, node, [body], allowedNetworks))
      if (nicError) return NextResponse.json({ error: nicError }, { status: 403 })
    }

    // IPAM auto-allocation: for each NIC bound to a SDN VNet that has a
    // ProxCenter-managed subnet, claim an IP from our IPAM and inject the
    // matching ipconfigN into the body. Only fires for QEMU (LXC has its
    // own ip-by-net0 syntax, treated separately if/when needed). Skipped
    // when the user explicitly set ipconfigN already (e.g. ip=dhcp for
    // PXE / non-cloud-init OS).
    //
    // Subnet lookup is keyed on (connectionId, bridge) — no tenant filter,
    // because the tenant authorisation already happened upstream via
    // resolveVdcForTenant + allowed bridges check.
    const allocations: Array<{ subnetId: string; ip: string }> = []
    let injectedDns: string[] = []
    if (type === 'qemu') {
      for (const key of Object.keys(body || {})) {
        const m = /^net(\d+)$/.exec(key)
        if (!m) continue
        const idx = m[1]
        const ipconfigKey = `ipconfig${idx}`
        // A caller-provided ipconfigN is kept as is. Its static IPv4 is the
        // address the guest takes: reserve that one in the IPAM. DHCP or a
        // value without an IPv4 address reserves nothing.
        const callerIpconfig = typeof body[ipconfigKey] === 'string' ? body[ipconfigKey].trim() : ''
        const callerStaticIp = callerIpconfig ? parseIpconfigLine(callerIpconfig).ip : null
        if (callerIpconfig && !callerStaticIp) continue
        const netStr = String(body[key] || '')
        const bridge = parseBridgeFromNet(netStr)
        if (!bridge) continue
        const subnet = await resolveSubnetForBridge(id, bridge)
        if (!subnet) continue

        // Make sure netN carries an explicit MAC so our IPAM can key on
        // it and a future re-create of the same VM with the same MAC
        // reuses the same IP. PVE accepts both "<model>=MAC,bridge=…" and
        // "<model>,bridge=…,macaddr=…" syntaxes; we normalise to the first.
        const existingMacMatch = /(?:^|=)(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}/.exec(netStr)
        let mac = existingMacMatch ? existingMacMatch[0].replace(/^=/, '').toUpperCase() : null
        if (!mac) {
          mac = generatePveMacAddress()
          // Inject the MAC into the model=… part so PVE doesn't roll its
          // own and our IPAM record stays in sync.
          const parts = netStr.split(',')
          // Replace first part (model token) — handle "virtio" or "virtio=AA:..".
          const head = parts[0] ?? 'virtio'
          const headModel = head.includes('=') ? head.split('=')[0] : head
          parts[0] = `${headModel}=${mac}`
          body[key] = parts.join(',')
        }

        try {
          const vmidNum = body.vmid != null ? Number(body.vmid) : null
          // Addresses the guests of the vDC pool already use without an IPAM
          // row (created outside ProxCenter, restored): never hand one out
          // again. Same scan as the template deploy, cached 60 s per subnet.
          const externalIps = scannedToIntSet(await scanUsedIpsForSubnet({
            conn,
            vdcPoolName: subnet.pvePoolName,
            vnetPveName: subnet.pveName,
            subnetId: subnet.subnetId,
            connectionId: id,
          }))
          const { allocation: allocated, created } = await allocateIpTracked({
            vdcId: subnet.vdcId,
            subnetId: subnet.subnetId,
            vnetId: subnet.vnetId,
            connectionId: id,
            mac,
            vmid: Number.isFinite(vmidNum) ? vmidNum : null,
            hostname: body.name || `vm-${body.vmid}`,
            externalIps,
            ...(callerStaticIp ? { hint: callerStaticIp } : {}),
          })
          if (!callerStaticIp) {
            const cidrInfo = parseCidr(subnet.cidr)
            const prefix = cidrInfo?.prefix
            body[ipconfigKey] = [
              `ip=${allocated.ip}${prefix !== undefined ? `/${prefix}` : ''}`,
              `gw=${subnet.gateway}`,
            ].join(',')
          }
          // Only what this request inserted is rolled back on failure: a MAC
          // the caller pinned may already hold its reservation (re-create of
          // the same guest), and releasing that row would drop it.
          if (created) allocations.push({ subnetId: subnet.subnetId, ip: allocated.ip })
          // DNS resolvers live at the VM level in PVE CloudInit (`nameserver`
          // is shared across NICs). Take the first non-empty list we see;
          // if multiple NICs declare different DNS the first one wins —
          // that's an edge case worth a warning eventually but not blocking.
          if (injectedDns.length === 0 && subnet.dnsServers.length > 0) {
            injectedDns = subnet.dnsServers
          }
        } catch (e: any) {
          // Roll back any previously allocated IPs from this same request
          // so we don't leave dangling reservations on a partial failure.
          for (const a of allocations) {
            try { await releaseIp({ subnetId: a.subnetId, ip: a.ip }) } catch { /* tolerate */ }
          }
          if (e instanceof IpamHintUnavailableError) {
            return NextResponse.json(
              { error: `IP ${e.hint} of ${ipconfigKey} cannot be reserved in subnet ${subnet.cidr}: outside the subnet, the gateway, or already in use` },
              { status: 409 },
            )
          }
          const msg = e instanceof IpamExhaustedError
            ? `Subnet ${subnet.cidr} is full — no free IP available`
            : `IPAM allocation failed: ${e?.message ?? String(e)}`
          return NextResponse.json({ error: msg }, { status: 500 })
        }
      }

      // Push DNS resolvers via CloudInit `nameserver` (space-separated). Skip
      // if the user already provided one to honour explicit overrides.
      if (injectedDns.length > 0 && !body.nameserver) {
        body.nameserver = injectedDns.join(' ')
      }
    }

    // Construire l'URL Proxmox
    const endpoint = `/nodes/${encodeURIComponent(node)}/${type}`

    // Appeler l'API Proxmox pour créer la VM/LXC
    let result: any
    try {
      result = await pveFetch<any>(conn, endpoint, {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json'
        }
      })
    } catch (err: any) {
      // Release IPAM allocations on PVE create failure — otherwise the IP
      // sits reserved without an actual VM behind it.
      for (const a of allocations) {
        try { await releaseIp({ subnetId: a.subnetId, ip: a.ip }) } catch { /* tolerate */ }
      }
      throw err
    }

    // The guest joins the pool from inside its task: its quota stays reserved
    // until the task is seen stopped.
    if (releaseQuota) {
      const release = releaseQuota
      const quotaUpid = typeof result === 'string' ? result : ''
      releaseQuota = null
      if (quotaUpid) after(() => releaseWhenTaskStops(conn, quotaUpid, node, release))
      else release()
    }

    // roadmap#192: the new guest shows on the next reload, not after the TTL.
    await refreshCachedGuests(id, conn, { type, vmid: body.vmid })

    return NextResponse.json({
      data: result,
      message: `${type === 'qemu' ? 'VM' : 'Container'} creation started`,
      allocatedIps: allocations.map(a => a.ip),
    })
  } catch (e: any) {
    if (e instanceof NicConfigError) return NextResponse.json({ error: e.message }, { status: 400 })
    const excluded = licenseExcludedResponse(e)
    if (excluded) return excluded
    console.error('Error creating guest:', e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  } finally {
    releaseQuota?.()
  }
}

export const POST = withAudit({ category: "vms", action: "create", resourceType: "guest", resourceTypeParam: "type", resourceBodyField: "vmid", resourceNameBodyField: "name" }, withPublicApiGuard("vm-create", handler))
