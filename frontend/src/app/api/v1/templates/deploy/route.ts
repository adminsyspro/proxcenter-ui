// src/app/api/v1/templates/deploy/route.ts
import { Prisma } from "@prisma/client"
import { NextResponse, after } from "next/server"

import { DEFAULT_TENANT_ID, getSessionPrisma, getCurrentTenantId } from "@/lib/tenant"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { guestCreationAccess, guestCreationPool } from "@/lib/rbac/guestCreation"
import { sensitiveNicPermissions, NicConfigError } from "@/lib/rbac/nicPermissions"
import { getActingUser } from "@/lib/auth/actingUser"
import type { Principal } from "@/lib/auth/principal"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { runWithBackgroundTenant } from "@/lib/tenant/background"
import { deploySchema } from "@/lib/schemas"
import { withoutCloudInitSecrets } from "@/lib/templates/blueprintSecrets"
import { getConnectionById } from "@/lib/connections/getConnection"
import { refreshCachedGuests } from "@/lib/cache/guestSetRefresh"
import { pveFetch } from "@/lib/proxmox/client"
import { downloadToStorage } from "@/lib/proxmox/download"
import { isNodeUrlFetchRefused, URL_IMAGE_REFUSED } from "@/lib/vdc/nodeUrlFetch"
import { selectDownloadStorage } from "@/lib/templates/downloadStorage"
import { customImageToCloudImage } from "@/lib/templates/cloudImages"
import { findCustomImageForTenant, isProviderImageSlug } from "@/lib/templates/customImageScope"
import { findBlueprintForTenant, CATALOG_NOT_GRANTED_IMAGE, CATALOG_NOT_GRANTED_BLUEPRINT } from "@/lib/templates/catalogGrants"
import { authorizeImageVolume, imageSourceForConnection, SourceVolumeError, type ImageVolumeSource } from '@/lib/templates/sourceVolume'
import { getCatalogNodeTlsVerify, resolveBuiltInImage } from "@/lib/templates/catalogStore"
import { catalogImageDownloadParams, customImageDownloadParams } from "@/lib/templates/imageDownload"
import { BUILT_IN_CATALOG_HIDDEN, isBuiltInCatalogHidden } from "@/lib/templates/builtInCatalogAccess"
import { supportsVmDisks } from "@/lib/proxmox/storage"
import { resolveVdcForTenant, checkAndReserveVdcQuota } from "@/lib/vdc/quota"
import { validateCpuAgainstPolicy, isPolicyRestrictive, resolveAllowedCpuModels, pickPolicyDefaultModel, parseCpuProperty } from "@/lib/vdc/computePolicy"
import { getAllowedNetworksForTenant, validateNetAgainstScope, resolveSubnetForBridge } from "@/lib/vdc/vnets"
import { withNicFirewall } from "@/lib/vdc/nicFirewall"
import { limitWrittenNics, NATIVE_VLAN, readBridgeFacts } from "@/lib/vdc/nativeVlan"
import { generatePveMacAddress } from "@/lib/vdc/sdn"
import { allocateIp, allocateIpTracked, releaseIp, IpamExhaustedError, IpamHintUnavailableError } from "@/lib/vdc/ipam"
import { parseIpconfigLine, scanUsedIpsForSubnet, scannedToIntSet } from "@/lib/vdc/ipamScan"
import { parseCidr } from "@/lib/vdc/network"
import { waitForTask } from "@/lib/proxmox/tasks"
import { getVdcScope, writableStoragesFor, stagingStoragesFor, readOnlyLibraryError } from "@/lib/vdc/scope"
import { policyQosSuffix } from "@/lib/vdc/drives"
import { checkVmidAgainstTenantRange } from "@/lib/tenant/vmidRange"
import { resolveProviderVdcTarget, type ProviderVdcTarget } from "@/lib/vdc/providerTarget"
import { withAudit } from "@/lib/audit/withAudit"
import { dataDiskKey, firmwareCreateParams } from "@/lib/templates/deployHardware"
import { cicustomValue } from "@/lib/templates/cloudInitCustomFile"
import { customFileRefusal } from "@/lib/templates/cloudInitCustomFileGuard"
import { haPermissionDenied, nonSharedStorages, registerHaResource, HA_LOCAL_STORAGE_ERROR } from "@/lib/proxmox/haRegistration"
import { quotaUnverifiableResponse } from "@/lib/vdc/quotaHttp"
import { QuotaUnverifiableError } from "@/lib/vdc/quotaErrors"
import { volumeSizeReader } from "@/lib/inventory/guestDiskTotals"
import { safeLog } from "@/lib/log/sanitize"
import { vdcPlacementRefusal } from "@/lib/vdc/placement"

export const runtime = "nodejs"

type DeploymentStatus = "pending" | "downloading" | "creating" | "configuring" | "starting" | "completed" | "failed"

// No cluster names here: the copies may sit on clusters the caller cannot see.
// The wizard names the ones it can, from its own connection list.
const IMAGE_NOT_ON_CLUSTER = 'This image has no copy on the selected cluster. Pick a cluster that holds one, or ask the image owner to add this cluster to the image.'

function targetAuditDetails(target: ProviderVdcTarget | null) {
  return target ? { targetVdcId: target.vdcId, targetTenantId: target.tenantId } : {}
}

async function updateDeployment(id: string, status: DeploymentStatus, extra: Record<string, any> = {}) {
  const prisma = await getSessionPrisma()
  await prisma.deployment.update({
    where: { id },
    data: {
      status,
      // A failure keeps the step it died on. Overwriting `currentStep` with
      // "failed" — a value that is not a step — left the progress stepper with
      // nothing to mark, so the operator saw a red bar and no reason (#967).
      ...(status === "failed" ? {} : { currentStep: status }),
      ...((status === "completed" || status === "failed") ? { completedAt: new Date() } : {}),
      ...extra,
    },
  })
}

/**
 * What an imported image takes on the target storage, in MB: its virtual size.
 * An image nobody can measure is refused, as any quota that cannot be read:
 * counted as nothing, it would pass.
 */
async function imageDiskMb(conn: any, node: string, volid: string): Promise<number> {
  let bytes = 0
  try {
    bytes = await volumeSizeReader(conn)(node, volid)
  } catch (err: any) {
    console.warn(`[templates/deploy] size of image "${safeLog(volid)}" unreadable on "${safeLog(node)}": ${safeLog(err?.message ?? err)}`)
  }
  if (!(bytes > 0)) throw new QuotaUnverifiableError()
  return Math.ceil(bytes / 1048576)
}

const quotaRefusal = (check: { violations: string[]; currentUsage: unknown }) => NextResponse.json({
  error: 'Quota exceeded',
  violations: check.violations,
  currentUsage: check.currentUsage,
}, { status: 409 })

async function handlePost(req: Request, ctx?: { principal?: Principal }) {
  // Quota of the new VM (roadmap#265): reserved from the check until the
  // pipeline ends, released here when the deployment is not started.
  let releaseQuota: (() => void) | null = null
  try {
    const prisma = await getSessionPrisma()
    const denied = await checkPermission(PERMISSIONS.VM_CREATE)
    if (denied) return denied

    const actingUser = await getActingUser()
    const rawBody = await req.json().catch(() => null)
    if (!rawBody) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })

    const parseResult = deploySchema.safeParse(rawBody)
    if (!parseResult.success) {
      return NextResponse.json(
        { error: "Invalid input", details: parseResult.error.flatten() },
        { status: 400 }
      )
    }

    const body = parseResult.data

    // vm.create held somewhere opened the request; it is needed on this cluster.
    const creation = await guestCreationAccess(body.connectionId)
    if (creation.denied) return creation.denied

    // An API token (roadmap#265) starts the VM only when it may power it on
    // (vms:power): vms:write alone deploys it stopped with `start: false`.
    // Saving a blueprint stays a wizard feature: a token has no author.
    const isToken = ctx?.principal?.kind === "token"
    const startVm = body.start !== false
    if (isToken && body.saveAsBlueprint) {
      return NextResponse.json({ error: "saveAsBlueprint is not available to API tokens" }, { status: 400 })
    }
    if (isToken && startVm) {
      const startDenied = await checkPermission(PERMISSIONS.VM_START, "vm", `${body.connectionId}:${body.node}:qemu:${body.vmid}`)
      if (startDenied) return startDenied
    }

    // Two tenants are in play. The caller's own (callerTenantId) owns the
    // deployment record, the catalogue it picked the image from and any
    // blueprint it saves. The tenant the guest is deployed FOR (tenantId)
    // carries every placement rule below. They differ only when a provider
    // administrator targets a tenant vDC explicitly (roadmap#65).
    const callerTenantId = await getCurrentTenantId()
    let tenantId = callerTenantId
    let target: ProviderVdcTarget | null = null
    if (body.targetVdcId) {
      const resolved = await resolveProviderVdcTarget(body.targetVdcId)
      if (!resolved.ok) return resolved.response
      if (resolved.target.connectionId !== body.connectionId) {
        return NextResponse.json({ error: 'The target vDC is not on this connection.' }, { status: 400 })
      }
      target = resolved.target
      tenantId = target.tenantId
    }

    // MSP VMID range: template/ISO deployments create brand-new guests too.
    const vmidRangeCheck = await checkVmidAgainstTenantRange(tenantId, Number(body.vmid))
    if (!vmidRangeCheck.ok) {
      return NextResponse.json({ error: vmidRangeCheck.error }, { status: vmidRangeCheck.status ?? 400 })
    }

    // Resolve the tenant's vDC for this connection+node so we can pin
    // the VM to its PVE pool. Without this the inventory filter (which
    // lists VMs by `pool === vdc.pvePoolName`) wouldn't surface the
    // deployed VM and the tenant would think the deploy failed.
    //
    // Errors are NOT swallowed here — a NODE_NOT_AUTHORIZED throw means
    // the tenant tried to deploy on a node outside its vDC and must be
    // refused; any other error must surface so the deploy stops before
    // we forge a PVE call. For non-provider tenants, vdcInfo MUST be
    // non-null afterwards: a tenant with no vDC on the connection has
    // no business creating a VM here.
    const isTenant = tenantId !== DEFAULT_TENANT_ID
    let vdcInfo: Awaited<ReturnType<typeof resolveVdcForTenant>> = null
    try {
      vdcInfo = await resolveVdcForTenant(tenantId, body.connectionId, body.node)
    } catch (e: any) {
      if (e?.message === 'NODE_NOT_AUTHORIZED') {
        return NextResponse.json({ error: target ? 'This node is not authorized for the target vDC' : 'This node is not authorized for your vDC' }, { status: 403 })
      }
      throw e
    }
    if (isTenant && !vdcInfo) {
      return NextResponse.json({ error: 'No vDC on this connection — deploy not allowed' }, { status: 403 })
    }
    // A vDC tenant's guest is filtered by the provider's policy, through the
    // NIC firewall flag the tenant does not control (#1539).
    const nicFirewall = callerTenantId !== DEFAULT_TENANT_ID && vdcInfo !== null
    // A tenant holds one vDC per connection, so this only trips on a vDC
    // disabled or moved between the two lookups.
    if (target && vdcInfo?.vdcId !== target.vdcId) {
      return NextResponse.json({ error: 'The target vDC is not available on this connection.' }, { status: 409 })
    }

    // The pool of the guest: the vDC's, else the one of a caller scoped to guests.
    const pooled = guestCreationPool(creation.perimeter, vdcInfo?.poolName ?? '')
    if (pooled.refused) return pooled.refused
    const guestPool = pooled.pool

    // Resolve the image: built-in first, then a custom row within the
    // caller's scope. The scope is the catalogue's (customImageScope): the
    // tenant's own images, the provider's shared entries, and the provider
    // entries granted to the tenant or to the TARGET vDC (#903). Looking only
    // under the caller's tenant used to refuse every shared template with
    // "Unknown image slug"; a provider slug outside the grants is a 403, so a
    // revoked entry is refused here and not only hidden from the list.
    let image = (await resolveBuiltInImage(body.imageSlug)) as any
    // The catalogue the caller picked from: a tenant the provider removed the
    // built-in catalogue from cannot deploy one of its images through the API.
    if (image && await isBuiltInCatalogHidden(callerTenantId)) {
      return NextResponse.json({ error: BUILT_IN_CATALOG_HIDDEN }, { status: 403 })
    }
    let isCustom = false
    // Built-in and provider catalogue images are provider content; a tenant's
    // own image is not, which narrows where it may be staged (#1120).
    let providerContent = true
    // Base name of the file a custom URL image is staged under. Keyed on the
    // image id, not on its slug: slugs are only unique per tenant, so
    // `custom-<tenant>-<name>` of one tenant can equal another tenant's or a
    // provider image's, and an existing staged file is reused without being
    // downloaded again. A cuid has no '-', so this name never falls in a
    // tenant's `custom-<slug>-` namespace either (#1120).
    let stagingName: string | null = null
    let sourceType = 'url'
    let volumeId: string | null = null
    let volumeSource: ImageVolumeSource | null = null
    const grantScope = { vdcId: vdcInfo?.vdcId ?? null }

    if (!image) {
      const customRow = await findCustomImageForTenant(callerTenantId, body.imageSlug, grantScope)
      if (!customRow) {
        if (callerTenantId !== DEFAULT_TENANT_ID && await isProviderImageSlug(body.imageSlug)) {
          return NextResponse.json({ error: CATALOG_NOT_GRANTED_IMAGE }, { status: 403 })
        }
        return NextResponse.json({ error: "Unknown image slug" }, { status: 400 })
      }
      // A URL image of a vDC tenant would have the node fetch that tenant's
      // URL, which download-url refuses it (images created before that rule
      // included). Provider images keep their URL, the provider set it.
      if (customRow.sourceType === 'url' && customRow.tenantId !== DEFAULT_TENANT_ID && await isNodeUrlFetchRefused(customRow.tenantId)) {
        return NextResponse.json({ error: URL_IMAGE_REFUSED }, { status: 403 })
      }
      image = customImageToCloudImage(customRow)
      isCustom = true
      providerContent = customRow.tenantId === DEFAULT_TENANT_ID
      stagingName = `custom-${customRow.id}`
      sourceType = customRow.sourceType
      volumeId = customRow.volumeId
      if (sourceType === 'volume') {
        // A volume image deploys from the copy held by the target cluster:
        // its source, or one its owner declared on another cluster (#44).
        volumeSource = imageSourceForConnection(customRow, body.connectionId)
        if (!volumeSource) {
          return NextResponse.json({ error: IMAGE_NOT_ON_CLUSTER }, { status: 400 })
        }
        volumeId = volumeSource.volumeId ?? null
      }
    }

    // A deployment "from a blueprint" is authorised on the blueprint too, not
    // only on the image it names (#903): the recipe must be the caller's own,
    // shared, or granted to the tenant or to the target vDC.
    let blueprintRow: Awaited<ReturnType<typeof findBlueprintForTenant>> = null
    if (body.blueprintId) {
      blueprintRow = await findBlueprintForTenant(callerTenantId, String(body.blueprintId), grantScope)
      if (!blueprintRow) {
        return NextResponse.json({ error: CATALOG_NOT_GRANTED_BLUEPRINT }, { status: 403 })
      }
    }

    // vDC compute policy (#893). The policy constrains what the tenant
    // chooses, never what the PROVIDER put in a blueprint: a blueprint owned
    // by the provider tenant keeps its model even outside the allowed set.
    // A tenant's own blueprint is a tenant choice and gets no exemption.
    // The wizard has no CPU picker and always submits its hidden `host`
    // default, so a model outside the set is replaced by the vDC default
    // (or first allowed model) rather than refused; only the advanced part
    // (flags, extra options) can still 400.
    if (vdcInfo && isPolicyRestrictive(vdcInfo.computePolicy)) {
      const policy = vdcInfo.computePolicy
      const hwCpu = (body.hardware ?? (body.hardware = {} as NonNullable<typeof body.hardware>)) as { cpu?: unknown }
      const requestedCpu: string = typeof hwCpu.cpu === 'string' ? hwCpu.cpu : ''
      const caps = policy.cpuModelMode === 'custom'
        ? await getConnectionById(body.connectionId)
            .then(capConn => pveFetch<any[]>(capConn, `/nodes/${encodeURIComponent(body.node)}/capabilities/qemu/cpu`))
            .catch(() => undefined)
        : undefined
      let trustedModel: string | null = null
      if (blueprintRow) {
        const bpHw = blueprintRow.hardware as { cpu?: unknown } | null
        if (blueprintRow.tenantId === DEFAULT_TENANT_ID && typeof bpHw?.cpu === 'string') trustedModel = parseCpuProperty(bpHw.cpu).model || null
      }
      const allowed = resolveAllowedCpuModels(policy, caps)
      const requestedModel = parseCpuProperty(requestedCpu).model
      if (allowed && requestedModel !== trustedModel && !allowed.has(requestedModel)) {
        const fallback = pickPolicyDefaultModel(policy, caps)
        if (!fallback) {
          return NextResponse.json({ error: 'The vDC compute policy allows no CPU model on this cluster.' }, { status: 400 })
        }
        hwCpu.cpu = fallback
      }
      const verdict = validateCpuAgainstPolicy(policy, { cpu: hwCpu.cpu }, { clusterCapabilities: caps, currentModel: trustedModel })
      if (verdict.ok === false) return NextResponse.json({ error: verdict.error }, { status: 400 })
    }

    // QoS suffix (`,iops_rd=..,iops_wr=..,mbps_rd=..,mbps_wr=..`) stamped onto
    // the data disk (scsi0 or the chosen bus) when body.storage carries a storage policy in the
    // tenant's vDC scope. Computed once below, inside the existing
    // `if (isTenant)` scope block: provider deploys never fetch scope, so
    // this stays '' for them by construction.
    let dataDiskQosSuffix = ''
    let deployNetworks: Awaited<ReturnType<typeof getAllowedNetworksForTenant>> = null
    let tenantStagingStorages: Set<string> | null = null
    // The storages a vDC tenant may read on this connection, for the custom
    // cloud-init file (roadmap#289). Null for the provider.
    let tenantReadableStorages: Set<string> | null = null

    const conn = await getConnectionById(body.connectionId)

    // A vDC tenant does not choose its host (lib/vdc/placement): the node it
    // sends must still be able to take the guest. A provider deploying into a
    // vDC chooses its node. Judged before the quota, whose reads of that node
    // would otherwise answer first, as a quota that cannot be verified.
    if (isTenant && !target) {
      const placementDenied = await vdcPlacementRefusal(conn, body.node)
      if (placementDenied) return placementDenied
    }

    // vDC quota enforcement. Mirrors the create-VM route on
    // /connections/[id]/guests/[type]/[node] so a tenant can't bypass
    // their CPU / RAM / storage / VM-count limits by going through the
    // template wizard instead. Provider (vdcInfo === null) is not
    // capped. The disk counts at body.hardware.diskSize here, and again
    // at the size of the image when that one is larger (growToImage below):
    // PVE allocates the whole image whatever size is asked for. The
    // ephemeral cloudinit drive is negligible and not metered.
    const vdc = vdcInfo
    const reserveQuota = (storageMb: number) => {
      const hw = body.hardware || ({} as any)
      const cores = Number.parseInt(String(hw.cores ?? '1'))
      const sockets = Number.parseInt(String(hw.sockets ?? '1'))
      const vcpus = (Number.isFinite(cores) ? cores : 1) * (Number.isFinite(sockets) ? sockets : 1)
      const ramMb = Number.parseInt(String(hw.memory ?? '512'))

      return checkAndReserveVdcQuota(body.connectionId, vdc!.poolName, vdc!.quota, {
        type: 'create',
        addVcpus: vcpus,
        addRamMb: Number.isFinite(ramMb) ? ramMb : 0,
        addStorageMb: storageMb,
        addVms: 1,
        addStorageMbByStorage: storageMb > 0 ? { [body.storage]: storageMb } : undefined,
      }, vdc!.storagePolicies ?? undefined, body.node, String(body.vmid))
    }
    let countedMb = 0
    if (vdc) {
      const diskGb = Number.parseInt(String(body.hardware?.diskSize ?? '0').replace(/G$/i, ''))
      countedMb = (Number.isFinite(diskGb) && diskGb > 0) ? diskGb * 1024 : 0
      const quotaCheck = await reserveQuota(countedMb)
      releaseQuota = quotaCheck.release

      if (!quotaCheck.allowed) return quotaRefusal(quotaCheck)
    }
    const storageLimited = !!vdc && ((vdc.quota?.maxStorageMb ?? null) !== null
      || (vdc.storagePolicies ?? []).some(p => p.storageId === body.storage && p.quotaMb !== null))
    /** The quota check of an image larger than what was counted, its reservation replacing `release`; null when nothing is left to count. */
    const growToImage = async (volid: string, release: (() => void) | null) => {
      const imageMb = storageLimited ? await imageDiskMb(conn, body.node, volid) : 0
      if (imageMb <= countedMb) return null
      release?.()
      countedMb = imageMb
      return reserveQuota(imageMb)
    }

    // Storage / bridge / ISO storage allow-lists from the tenant's vDC
    // scope. Tenants must pick infra they actually own; the wizard
    // already enforces this client-side, but the API contract has to
    // hold against forged payloads too.
    if (isTenant) {
      // A provider targeting a vDC has no view context of that tenant: read
      // the tenant's whole scope, which holds one vDC on this connection.
      const scope = await getVdcScope(tenantId, target ? { ignoreVdcContext: true } : undefined)
      if (!scope) {
        return NextResponse.json({ error: 'Tenant vDC scope not resolved' }, { status: 403 })
      }
      // The data disk lands on body.storage: a write, judged on the writable
      // set so a read-only ISO library (#894) is refused even when visible.
      const visibleStorages = scope.storagesByConnection.get(body.connectionId) ?? new Set<string>()
      const writableStorages = writableStoragesFor(scope, body.connectionId)
      tenantStagingStorages = stagingStoragesFor(scope, body.connectionId, providerContent)
      tenantReadableStorages = visibleStorages
      if (!writableStorages.has(body.storage)) {
        return NextResponse.json(
          { error: visibleStorages.has(body.storage) ? readOnlyLibraryError(body.storage) : `Storage "${body.storage}" is not authorised for this tenant.` },
          { status: 403 },
        )
      }
      // The ISO storage is only READ when the ISO already exists as a PVE
      // volume; a URL download writes the file there first, so a library
      // may serve an existing ISO but never receive a download.
      if (body.isoStorage) {
        const isoIsWrite = sourceType !== 'volume'
        const isoAllowed = isoIsWrite ? writableStorages : visibleStorages
        if (!isoAllowed.has(body.isoStorage)) {
          return NextResponse.json(
            { error: isoIsWrite && visibleStorages.has(body.isoStorage) ? readOnlyLibraryError(body.isoStorage) : `ISO storage "${body.isoStorage}" is not authorised for this tenant.` },
            { status: 403 },
          )
        }
      }

      // Storage-policy QoS: body.storage may carry a tier's IOPS/MBPS caps in
      // this tenant's scope. Resolved once here so both the cloud-image and
      // ISO createParams branches stamp the identical suffix on the data disk.
      const policiesByStorage = scope.storagePoliciesByConnection?.get(body.connectionId)
      dataDiskQosSuffix = policyQosSuffix(policiesByStorage?.get(body.storage))

      const allowedNetworks = await getAllowedNetworksForTenant(tenantId, body.connectionId)
      deployNetworks = allowedNetworks
      const bridge = body.hardware?.networkBridge
      if (allowedNetworks !== null && bridge) {
        const rawTag = body.hardware?.vlanTag
        // The pipeline below builds `,tag=${hw.vlanTag}` on plain truthiness,
        // so the probe mirrors it: a tag that will be sent must be a plain
        // integer, otherwise a forged "10,tag=250" would smuggle a second key.
        if (rawTag && !/^\d+$/.test(String(rawTag))) {
          return NextResponse.json({ error: 'vlanTag must be a positive integer' }, { status: 400 })
        }
        // Probe the string the pipeline will actually build: networkModel is a
        // free-form tenant field too, so a forged "virtio,tag=250" would slip a
        // tag past a probe that hardcoded the model.
        const netStr = `${body.hardware?.networkModel || 'virtio'},bridge=${bridge}${rawTag ? `,tag=${rawTag}` : ''}`
        const verdict = validateNetAgainstScope(netStr, allowedNetworks)
        if (verdict.ok === false) return NextResponse.json({ error: verdict.error }, { status: 403 })
      }
    }

    if (callerTenantId !== DEFAULT_TENANT_ID) {
      const hw = body.hardware
      // Mirror every NIC the pipeline can build: the ISO path pins
      // body.staticMac into the model token (see the IPAM reservation below).
      const requestedModel = `${hw?.networkModel || 'virtio'}${body.staticMac ? `=${body.staticMac}` : ''}`
      const requestedNet = `${requestedModel},bridge=${hw?.networkBridge || 'vmbr0'}${hw?.vlanTag ? `,tag=${hw.vlanTag}` : ''}`
      for (const permission of sensitiveNicPermissions({ net0: requestedNet })) {
        const sensitiveDenied = await checkPermission(permission, 'vm', `${body.connectionId}:${body.node}:qemu:${body.vmid}`)
        if (sensitiveDenied) return sensitiveDenied
      }
    }

    // A NIC without a tag gets the native VLAN of a shared bridge, not all of
    // them. After the VLAN permission: this tag is ProxCenter's, not the caller's.
    if (deployNetworks !== null && body.hardware?.networkBridge && !body.hardware.vlanTag) {
      const probe: Record<string, unknown> = { net0: `virtio,bridge=${body.hardware.networkBridge}` }
      const untagged = probe.net0
      const nicError = limitWrittenNics(probe, deployNetworks, await readBridgeFacts(conn, body.node, [probe], deployNetworks))
      if (nicError) return NextResponse.json({ error: nicError }, { status: 403 })
      if (probe.net0 !== untagged) body.hardware.vlanTag = Number(NATIVE_VLAN)
    }

    // HA at creation (#181): same rights as the HA tab, and only on shared
    // storage, checked before anything is created.
    if (body.ha) {
      const haDenied = await haPermissionDenied(body.connectionId)
      if (haDenied) return haDenied
      if ((await nonSharedStorages(conn, [body.storage])).length > 0) {
        return NextResponse.json({ error: HA_LOCAL_STORAGE_ERROR }, { status: 400 })
      }
    }

    if (volumeSource) {
      await authorizeImageVolume({ tenantId: callerTenantId, source: volumeSource, target: { connectionId: body.connectionId, node: body.node }, publishedImage: volumeSource })
      // Known before the deployment starts: refused here rather than halfway.
      if (volumeId && String(image?.format || '').toLowerCase() !== 'iso') {
        const grown = await growToImage(volumeId, releaseQuota)
        if (grown) {
          releaseQuota = grown.release
          if (!grown.allowed) return quotaRefusal(grown)
        }
      }
    }

    // Custom cloud-init file (roadmap#289), checked before anything is
    // created. An ISO deployment has no cloud-init drive: the file is ignored.
    const customFile = String(image?.format || '').toLowerCase() === 'iso' ? undefined : body.cloudInit?.customFile
    if (customFile) {
      // Only a vDC tenant consuming a provider blueprint is exempted: a provider
      // user writes provider blueprints with vm.create alone, so trusting them
      // for the provider would skip its own storage check.
      const bpCi = callerTenantId !== DEFAULT_TENANT_ID && blueprintRow?.tenantId === DEFAULT_TENANT_ID ? blueprintRow.cloudInit as { customFile?: unknown } | null : null
      const customDenied = await customFileRefusal({
        fileOwner: callerTenantId === DEFAULT_TENANT_ID ? null : callerTenantId,
        connectionId: body.connectionId,
        conn,
        node: body.node,
        file: customFile,
        slot: body.cloudInit?.customFileSlot,
        tenantStorages: isTenant ? (tenantReadableStorages ?? new Set<string>()) : null,
        trustedFile: typeof bpCi?.customFile === 'string' ? bpCi.customFile : null,
      })
      if (customDenied) return customDenied
    }

    const deploymentConfig = {
      storage: body.storage,
      vmName: body.vmName,
      hardware: body.hardware,
      // The retry record: never the cloud-init password (roadmap#265). The
      // pipeline reads the request body, not this.
      cloudInit: body.cloudInit ? withoutCloudInitSecrets({ cloudInit: body.cloudInit }).cloudInit : body.cloudInit,
      ...(body.ha ? { ha: true } : {}),
      // Kept for the history and for a retry, which must land in the same
      // vDC. The record itself stays the caller's, where its progress is read.
      ...(target ? { targetVdcId: target.vdcId } : {}),
      // Who follows it whatever their scope: the guest does not exist yet.
      ...(actingUser?.id ? { requestedBy: actingUser.id } : {}),
    }

    // Create deployment record
    const deployment = await prisma.deployment.create({
      data: {
        connectionId: body.connectionId,
        node: body.node,
        vmid: body.vmid,
        vmName: body.vmName || null,
        imageSlug: body.imageSlug,
        blueprintId: body.blueprintId || null,
        blueprintName: body.blueprintName || null,
        config: deploymentConfig,
        status: "pending",
        currentStep: "pending",
        startedAt: new Date(),
      },
    })

    // Save as blueprint if requested
    if (body.saveAsBlueprint && body.blueprintName) {
      await prisma.blueprint.create({
        data: {
          name: body.blueprintName,
          imageSlug: body.imageSlug,
          hardware: body.hardware,
          // JsonNull is what a JS null always wrote into this Json? column.
          cloudInit: body.cloudInit ? withoutCloudInitSecrets({ cloudInit: body.cloudInit }).cloudInit : Prisma.JsonNull,
          createdBy: actingUser?.id || null,
        },
      }).catch(() => {}) // Non-blocking
    }

    // True when the resolved image is an install-media ISO. We branch the
    // pipeline below: no cloud-init disk import, no auto-start — the VM is
    // created stopped with the ISO mounted on a CD-ROM drive so the tenant
    // can run the installer manually via the noVNC console.
    const isIsoMode = String(image?.format || '').toLowerCase() === 'iso'

    if (isIsoMode && !body.isoStorage) {
      return NextResponse.json(
        { error: "isoStorage is required when deploying from an ISO image" },
        { status: 400 }
      )
    }

    // Run the deployment pipeline asynchronously after the response is sent.
    // The VM joins the pool inside the pipeline: its quota goes with it.
    // It runs with the tenant of the request: a token revoked or expired in
    // the meantime must not leave the deployment record unfinished.
    let releasePipelineQuota = releaseQuota
    releaseQuota = null
    after(() => runWithBackgroundTenant(callerTenantId, async () => {
      // Hoisted so the catch below can release the IPAM reservation if
      // the pipeline throws after we've claimed an IP. `let` inside the
      // try wouldn't be visible from the sibling catch block.
      let ipamAllocation: { subnetId: string; ip: string } | null = null
      try {
        if (volumeSource) {
          // Recheck before the background worker writes to PVE. A source
          // that disappeared or changed ownership must never be imported.
          const currentRow = await findCustomImageForTenant(callerTenantId, body.imageSlug, grantScope)
          const currentSource = currentRow && imageSourceForConnection(currentRow, body.connectionId)
          if (!currentSource || currentSource.sourceType !== 'volume'
            || currentSource.volumeId !== volumeSource.volumeId
            || currentSource.sourceConnectionId !== volumeSource.sourceConnectionId
            || currentSource.sourceNode !== volumeSource.sourceNode
            || currentSource.format !== volumeSource.format) {
            throw new SourceVolumeError('The source image changed. Start the deployment again.')
          }
          await authorizeImageVolume({ tenantId: callerTenantId, source: currentSource, target: { connectionId: body.connectionId, node: body.node }, publishedImage: currentSource })
        }
        // ─────────── ISO branch ───────────────────────────────────────
        // Stops at the "creating" step (no cloud-init, no start). The VM
        // boots from CD-ROM on first power-up and the user installs the
        // OS manually via the console.
        if (isIsoMode) {
          await runIsoDeploy({
            deploymentId: deployment.id,
            deploymentConfig,
            conn,
            body,
            image,
            isCustom,
            stagingName,
            sourceType,
            volumeId,
            guestPool,
            target,
            dataDiskQosSuffix,
            nicFirewall,
            onIpamAllocation: (alloc) => { ipamAllocation = alloc },
          })
          return
        }

        let importVolume: string

        if (sourceType === 'volume' && volumeId) {
          // ── Volume mode: image already on PVE storage, skip download ──
          await updateDeployment(deployment.id, "downloading")
          importVolume = volumeId
        } else {
          // ── URL mode: download image to storage ──
          // Step 1: Download image to storage (skip if already present)
          await updateDeployment(deployment.id, "downloading")

          // Filename strategy:
          //  - Built-in images (Ubuntu official, etc.): keep the upstream
          //    filename so all tenants share the same downloaded artefact
          //    (natural deduplication on the same PVE storage).
          //  - Custom images: derive from the image id (`stagingName`), so
          //    two images never share a staged file, even when their slugs
          //    collide across tenants.
          const rawFilename = isCustom
            ? `${stagingName}.${image.format}`
            : (image.downloadUrl.split("/").pop() || `${image.slug}.${image.format}`)
          // PVE import content type requires .qcow2/.raw/.vmdk extension — rename .img to .qcow2
          const urlFilename = rawFilename.replace(/\.img$/, ".qcow2")

          // Determine if target storage is file-based (supports download-url) or block-based
          const storageConfig = await pveFetch<any>(
            conn,
            `/storage/${encodeURIComponent(body.storage)}`
          )
          const storageType = storageConfig?.type || "dir"

          // Reject storages that don't support VM disk images (e.g. CephFS)
          if (!supportsVmDisks(storageType)) {
            throw new Error(
              `Storage '${body.storage}' (type '${storageType}') does not support VM disk images. ` +
              `Please select a storage that supports VM images (e.g. dir, NFS, RBD, LVM, ZFS).`
            )
          }

          // The backing technology supports images, but PVE also requires the
          // storage to be configured with `content=images` (or rootdir for
          // containers). The default `local` directory storage typically only
          // ships with `iso,vztmpl,backup` and PVE rejects vm creation with a
          // 400 — check up front so we surface a readable error instead of
          // the cryptic Proxmox parameter-verification message.
          const storageContent = String(storageConfig?.content || '')
          if (!storageContent.split(',').map(s => s.trim()).some(c => c === 'images' || c === 'rootdir')) {
            throw new Error(
              `Storage '${body.storage}' is not configured for VM disk images ` +
              `(content="${storageContent || 'unknown'}"). Pick another storage in your vDC ` +
              `that includes "images" in its content types (e.g. local-lvm, ceph, NFS).`
            )
          }

          const nodeStorages = await pveFetch<any[]>(
            conn,
            `/nodes/${encodeURIComponent(body.node)}/storage`,
          )
          const downloadStorage = selectDownloadStorage(nodeStorages, body.storage, tenantStagingStorages)
          if (!downloadStorage) {
            throw new Error(
              `No active, writable file-based storage with Import content enabled is available on node '${body.node}'. ` +
              `Ask your Proxmox administrator to configure an import storage and, for a tenant, add it to the vDC ` +
              `(as an ISO library, or a storage policy). ` +
              `ProxCenter does not change storage content types automatically.`,
            )
          }
          await updateDeployment(deployment.id, "downloading", {
            config: { ...deploymentConfig, downloadStorage },
          })

          // Check if image already exists on download storage
          const storageContents = await pveFetch<any[]>(
            conn,
            `/nodes/${encodeURIComponent(body.node)}/storage/${encodeURIComponent(downloadStorage)}/content?content=import`
          ).catch(() => [])

          const imageAlreadyExists = (storageContents || []).some(
            (item: any) => item.volid?.endsWith(`/${urlFilename}`) || item.volid?.endsWith(`:import/${urlFilename}`)
          )

          if (!imageAlreadyExists) {
            // Certificate verified, and for a catalog image the checksum its
            // vendor publishes: Proxmox refuses a file that does not match.
            const integrity = isCustom
              ? customImageDownloadParams(image)
              : await catalogImageDownloadParams(image, { nodeTlsVerify: await getCatalogNodeTlsVerify() })
            const downloadParams = new URLSearchParams({
              url: image.downloadUrl,
              content: "import",
              filename: urlFilename,
              node: body.node,
              storage: downloadStorage,
              ...integrity,
            })

            const downloadResult = await downloadToStorage(conn, body.node, downloadStorage, downloadParams)

            // If download returned a task UPID, wait for it to complete
            if (downloadResult) {
              const upid = downloadResult
              await updateDeployment(deployment.id, "downloading", { taskUpid: String(upid) })
              await waitForTask(conn, body.node, String(upid))
            }
          }

          importVolume = `${downloadStorage}:import/${urlFilename}`
        }

        // The image is only known for sure now: just downloaded, or replaced
        // since the request.
        const grown = await growToImage(importVolume, releasePipelineQuota)
        if (grown) {
          releasePipelineQuota = grown.release
          if (!grown.allowed) throw new Error(`Quota exceeded: ${grown.violations.join('; ')}`)
        }

        // Step 2: Create VM with imported disk
        await updateDeployment(deployment.id, "creating")

        const hw = body.hardware

        // IPAM auto-allocation via our own SQLite-backed IPAM. The deploy
        // wizard restricts the bridge picker to SDN VNets, so when the
        // chosen VNet has an IPAM-enabled subnet we mint a stable MAC,
        // claim an IP from the IPAM, and inject the matching ipconfig0 —
        // without this the VM hangs at systemd-networkd-wait-online
        // because PVE-native DHCP isn't available on VXLAN.
        //
        // Lookup uses connectionId+bridge (no tenant filter) so a
        // super-admin (default tenant) deploying into a tenant-owned
        // vDC still hits the IPAM path. Authorisation was already done
        // upstream by resolveVdcForTenant + RBAC.
        let netSpec = `${hw.networkModel},bridge=${hw.networkBridge}${hw.vlanTag ? `,tag=${hw.vlanTag}` : ""}`
        let ipamIpconfig0: string | null = null
        let ipamDns: string[] = []

        const subnet = await resolveSubnetForBridge(body.connectionId, hw.networkBridge)
        if (subnet) {
          // A static address the caller passes in cloud-init is the one the
          // guest will use: reserve that one, not the first free address,
          // or the IPAM records an address the guest never takes and leaves
          // the one it does take free for the next VM.
          const callerIpconfig0 = (body.cloudInit?.ipconfig0 || '').trim()
          const callerStaticIp = callerIpconfig0 && callerIpconfig0 !== 'ip=dhcp'
            ? parseIpconfigLine(callerIpconfig0).ip
            : null
          const mac = generatePveMacAddress()
          // Pin the MAC into the model token so PVE doesn't roll its own
          // and our IPAM record stays in sync across rebuilds.
          netSpec = `${hw.networkModel}=${mac},bridge=${hw.networkBridge}${hw.vlanTag ? `,tag=${hw.vlanTag}` : ""}`
          try {
            // Scan the vDC pool for IPs already deployed in PVE configs but
            // not tracked by our IPAM (CLI-created VMs, restored backups,
            // etc.). The result merges into the allocator's "taken" set so
            // we never collide with an out-of-band IP. Cached for 60s.
            // We use subnet.pvePoolName, NOT vdcInfo.poolName, because the
            // latter is null when a super-admin (default tenant) deploys
            // into another tenant's vDC — but the subnet still belongs to
            // a real pool we can scan.
            const externalScanned = await scanUsedIpsForSubnet({
              conn,
              vdcPoolName: subnet.pvePoolName,
              vnetPveName: subnet.pveName,
              subnetId: subnet.subnetId,
              connectionId: body.connectionId,
            })
            const externalIps = scannedToIntSet(externalScanned)
            const allocated = await allocateIp({
              vdcId: subnet.vdcId,
              subnetId: subnet.subnetId,
              vnetId: subnet.vnetId,
              connectionId: body.connectionId,
              mac,
              vmid: body.vmid,
              hostname: body.vmName || `vm-${body.vmid}`,
              externalIps,
              ...(callerStaticIp ? { hint: callerStaticIp } : {}),
            })
            ipamAllocation = { subnetId: subnet.subnetId, ip: allocated.ip }
            const cidrInfo = parseCidr(subnet.cidr)
            const prefix = cidrInfo?.prefix
            ipamIpconfig0 = [
              `ip=${allocated.ip}${prefix !== undefined ? `/${prefix}` : ''}`,
              `gw=${subnet.gateway}`,
            ].join(',')
            ipamDns = subnet.dnsServers
          } catch (err: any) {
            let msg = `IPAM allocation failed: ${err?.message ?? String(err)}`
            if (err instanceof IpamExhaustedError) msg = `Subnet ${subnet.cidr} is full — no free IP available`
            if (err instanceof IpamHintUnavailableError) {
              msg = `IP ${err.hint} passed in cloud-init ipconfig0 cannot be reserved in subnet ${subnet.cidr}: outside the subnet, the gateway, or already in use`
            }
            // The outer catch persists the original IPAM message in Deployment.error.
            throw new Error(msg)
          }
        }

        // Firmware, machine, TPM, bus and display come from the wizard
        // (#181): a UEFI Windows image needs OVMF + an EFI disk, and one
        // that boots from SATA must not land on SCSI.
        const diskKey = dataDiskKey(hw.diskBus)
        const createParams = new URLSearchParams({
          vmid: String(body.vmid),
          name: body.vmName || `${image.slug}-${body.vmid}`,
          ostype: hw.ostype,
          cores: String(hw.cores),
          sockets: String(hw.sockets),
          memory: String(hw.memory),
          cpu: hw.cpu,
          scsihw: hw.scsihw,
          [diskKey]: `${body.storage}:0,import-from=${importVolume}${dataDiskQosSuffix}`,
          net0: nicFirewall ? withNicFirewall(netSpec, true) : netSpec,
          ide2: `${body.storage}:cloudinit`,
          boot: `order=${diskKey}`,
          agent: hw.agent ? "1" : "0",
          ...firmwareCreateParams(hw, body.storage),
        })

        // Pin the VM to the tenant's vDC pool so it surfaces in their
        // inventory (the inventory stream filters by pool === vdc.pvePoolName).
        if (guestPool) {
          createParams.set('pool', guestPool)
        }

        const createResult = await pveFetch<any>(
          conn,
          `/nodes/${encodeURIComponent(body.node)}/qemu`,
          { method: "POST", body: createParams }
        )

        // Wait for VM creation task — store its UPID for live tracking
        if (createResult) {
          await updateDeployment(deployment.id, "creating", { taskUpid: String(createResult) })
          await waitForTask(conn, body.node, String(createResult))
        }
        // roadmap#192: the deployed guest shows on the next reload.
        await refreshCachedGuests(body.connectionId, conn, { type: 'qemu', vmid: body.vmid })

        // Step 3: Configure cloud-init
        await updateDeployment(deployment.id, "configuring", { taskUpid: null })

        if (body.cloudInit) {
          const ci = body.cloudInit
          // Build body manually — PVE expects ipconfig values with raw "=" signs.
          // sshkeys must be double-encoded: PVE form-decodes the body, then
          // URL-decodes the sshkeys value internally.
          const ciParts: string[] = []
          if (ci.ciuser) ciParts.push(`ciuser=${encodeURIComponent(ci.ciuser)}`)
          if (ci.cipassword) ciParts.push(`cipassword=${encodeURIComponent(ci.cipassword)}`)
          if (ci.sshKeys) ciParts.push(`sshkeys=${encodeURIComponent(encodeURIComponent(ci.sshKeys))}`)
          // Resolve ipconfig0: prefer the IPAM-allocated static config when
          // we have one, unless the user explicitly typed a non-default
          // value (anything other than the wizard's `ip=dhcp` default).
          // Without this, IPAM-managed VNets (no DHCP server) leave the VM
          // hanging at systemd-networkd-wait-online.
          const userIpconfig0 = (ci.ipconfig0 || '').trim()
          const userPickedDefault = userIpconfig0 === '' || userIpconfig0 === 'ip=dhcp'
          const effectiveIpconfig0 = ipamIpconfig0 && userPickedDefault ? ipamIpconfig0 : ci.ipconfig0
          if (effectiveIpconfig0) {
            // Sanitize: trim spaces around commas (PVE rejects " ip" vs "ip")
            const sanitized = effectiveIpconfig0.split(',').map((s: string) => s.trim()).filter(Boolean).join(',')
            ciParts.push(`ipconfig0=${encodeURIComponent(sanitized)}`)
          }
          // Same logic for DNS — let the subnet's resolvers in unless the
          // user already pointed at a specific server.
          const effectiveNameserver = ci.nameserver || (ipamDns.length > 0 ? ipamDns.join(' ') : '')
          if (effectiveNameserver) ciParts.push(`nameserver=${encodeURIComponent(effectiveNameserver)}`)
          if (ci.searchdomain) ciParts.push(`searchdomain=${encodeURIComponent(ci.searchdomain)}`)
          if (customFile) ciParts.push(`cicustom=${encodeURIComponent(cicustomValue(customFile, ci.customFileSlot))}`)

          if (ciParts.length > 0) {
            await pveFetch<any>(
              conn,
              `/nodes/${encodeURIComponent(body.node)}/qemu/${body.vmid}/config`,
              {
                method: "PUT",
                body: ciParts.join('&'),
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
              } as any
            )
          }
        }

        // Step 4: Resize disk if needed
        const diskSizeNum = Number.parseInt(hw.diskSize)
        if (diskSizeNum > 0) {
          await pveFetch<any>(
            conn,
            `/nodes/${encodeURIComponent(body.node)}/qemu/${body.vmid}/resize`,
            {
              method: "PUT",
              body: new URLSearchParams({ disk: diskKey, size: hw.diskSize }),
            }
          )
        }

        // Step 5: Start VM, unless the caller deploys it stopped (roadmap#265)
        if (startVm) {
          await updateDeployment(deployment.id, "starting", { taskUpid: null })

          await pveFetch<any>(
            conn,
            `/nodes/${encodeURIComponent(body.node)}/qemu/${body.vmid}/status/start`,
            { method: "POST" }
          )
        }

        // The VM exists: an HA registration failure is reported on the
        // deployment, it does not turn a working VM into a failed one.
        const haError = body.ha ? await registerHaOrReason(conn, body.vmid, startVm ? 'started' : 'stopped') : null

        // Done!
        await updateDeployment(deployment.id, "completed", haError ? { error: haError } : {})

        // Audit
        const { audit } = await import("@/lib/audit")
        await audit({
          action: "create",
          category: "templates",
          resourceType: "vm",
          resourceId: String(body.vmid),
          resourceName: body.vmName || `${image.slug}-${body.vmid}`,
          details: { imageSlug: body.imageSlug, node: body.node, connectionId: body.connectionId, diskBus: hw.diskBus ?? 'scsi', bios: hw.bios ?? 'seabios', ...(body.ha ? { ha: !haError } : {}), ...targetAuditDetails(target) },
          status: "success",
        })
      } catch (err: any) {
        // Roll back the IPAM allocation when the deploy pipeline fails after
        // we've claimed an IP — otherwise it sits reserved against a VM
        // that never finished creating (or got cleaned up by PVE on error).
        if (ipamAllocation) {
          try {
            await releaseIp({
              subnetId: ipamAllocation.subnetId,
              ip: ipamAllocation.ip,
            })
          } catch { /* tolerate */ }
        }
        await updateDeployment(deployment.id, "failed", { error: err?.message || String(err) })
      } finally {
        releasePipelineQuota?.()
      }
    }))

    // Return immediately — the pipeline runs in after()
    return NextResponse.json({ data: { deploymentId: deployment.id, status: "pending", vmid: body.vmid } })
  } catch (e: any) {
    const unverifiable = quotaUnverifiableResponse(e)
    if (unverifiable) return unverifiable
    if (e instanceof SourceVolumeError) return NextResponse.json({ error: e.message }, { status: e.status })
    if (e instanceof NicConfigError) return NextResponse.json({ error: e.message }, { status: 400 })
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  } finally {
    releaseQuota?.()
  }
}

/**
 * ISO deployment pipeline. Creates a stopped VM with:
 *  - empty data disk on `body.storage`
 *  - boot ISO mounted on ide2 from `body.isoStorage`
 *  - SeaBIOS or OVMF+efidisk0 (pre-enrolled-keys=1 for Windows Secure Boot)
 *  - q35 machine, std VGA (graphical install via noVNC)
 *
 * The VM is NOT started — the user runs the installer manually.
 */
async function runIsoDeploy(args: {
  deploymentId: string
  deploymentConfig: Record<string, unknown>
  conn: any
  body: any
  image: any
  isCustom: boolean
  /** Staged file base name of a custom image (see the POST handler). */
  stagingName: string | null
  sourceType: string
  volumeId: string | null
  /** Resource pool the guest joins, empty for none. */
  guestPool: string
  /** Tenant vDC a provider deploys into, recorded in the audit entry. */
  target: ProviderVdcTarget | null
  /** Storage-policy QoS suffix for the data disk (on the chosen bus), computed once by
   *  the caller (empty string when body.storage carries no policy, or the
   *  tenant is the provider). Never applied to ide2 or efidisk0. */
  dataDiskQosSuffix: string
  /** Turn the NIC firewall on: a vDC tenant's guest is filtered by the provider's policy (#1539). */
  nicFirewall: boolean
  /** Optional sink the caller fills in once we've claimed an IP — lets
   *  the parent's try/catch release the reservation if any later step
   *  throws (waitForTask timeout, audit failure, etc.). */
  onIpamAllocation?: (alloc: { subnetId: string; ip: string }) => void
}): Promise<void> {
  const { deploymentId, deploymentConfig, conn, body, image, isCustom, stagingName, sourceType, volumeId, guestPool, target, dataDiskQosSuffix, nicFirewall, onIpamAllocation } = args
  const hw = body.hardware
  const isoStorage: string = body.isoStorage

  // ── Step 1: Resolve / download the ISO ──
  await updateDeployment(deploymentId, "downloading", { config: { ...deploymentConfig, downloadStorage: isoStorage } })

  let isoVolume: string

  if (sourceType === 'volume' && volumeId) {
    // ISO already on a PVE storage. Keep its volid as-is — PVE accepts
    // `<storage>:iso/<file>.iso` directly on the ide2 line.
    isoVolume = volumeId
  } else {
    // URL mode: download to the user-selected ISO storage with content=iso.
    const rawFilename = isCustom
      ? `${stagingName}.iso`
      : (image.downloadUrl?.split("/").pop() || `${image.slug}.iso`)
    const isoFilename = rawFilename.toLowerCase().endsWith('.iso') ? rawFilename : `${rawFilename}.iso`

    const isoStorageConfig = await pveFetch<any>(
      conn,
      `/storage/${encodeURIComponent(isoStorage)}`
    )
    const isoContent = String(isoStorageConfig?.content || '')
    if (!isoContent.split(',').map((s: string) => s.trim()).includes('iso')) {
      throw new Error(
        `Storage '${isoStorage}' is not configured for ISO images ` +
        `(content="${isoContent || 'unknown'}"). Pick another ISO-capable storage in your vDC.`
      )
    }

    // Skip download if the ISO is already there
    const existing = await pveFetch<any[]>(
      conn,
      `/nodes/${encodeURIComponent(body.node)}/storage/${encodeURIComponent(isoStorage)}/content?content=iso`
    ).catch(() => [])

    const alreadyPresent = (existing || []).some(
      (item: any) => item.volid?.endsWith(`:iso/${isoFilename}`) || item.volid?.endsWith(`/${isoFilename}`)
    )

    if (!alreadyPresent) {
      const integrity = isCustom
              ? customImageDownloadParams(image)
              : await catalogImageDownloadParams(image, { nodeTlsVerify: await getCatalogNodeTlsVerify() })
      const downloadParams = new URLSearchParams({
        url: image.downloadUrl,
        content: "iso",
        filename: isoFilename,
        node: body.node,
        storage: isoStorage,
        ...integrity,
      })
      const downloadResult = await downloadToStorage(conn, body.node, isoStorage, downloadParams)
      if (downloadResult) {
        await updateDeployment(deploymentId, "downloading", { taskUpid: String(downloadResult) })
        await waitForTask(conn, body.node, String(downloadResult))
      }
    }

    isoVolume = `${isoStorage}:iso/${isoFilename}`
  }

  // ── Step 2: Create VM with empty disk + ISO on ide2 ──
  await updateDeployment(deploymentId, "creating", { taskUpid: null })

  const diskSizeGb = String(hw.diskSize).replace(/G$/i, '') // "32G" → "32"
  const useUefi = hw.bios === 'ovmf'
  // Windows setup only sees a SCSI disk once the VirtIO driver is loaded:
  // the bus is the user's choice, SATA needs no driver (#181).
  const isoDiskKey = dataDiskKey(hw.diskBus)

  // ── IPAM reservation for ISO mode ──
  // PVE auto-generates a MAC unless we pin one. For ISO installs on an
  // IPAM-managed VNet, we need a deterministic MAC so the IPAM row stays
  // in lock-step with whatever the tenant types into the OS installer.
  // The wizard pre-allocates the IP and MAC client-side and submits them
  // here as `staticIp` / `staticMac`; we then claim them in the IPAM with
  // a hint.
  let isoNetSpec = `${hw.networkModel},bridge=${hw.networkBridge}${hw.vlanTag ? `,tag=${hw.vlanTag}` : ""}`
  let isoIpamAlloc: { subnetId: string; ip: string } | null = null
  const isoSubnet = await resolveSubnetForBridge(body.connectionId, hw.networkBridge)
  if (isoSubnet) {
    if (!body.staticIp) {
      throw new Error('Static IP is required when deploying an ISO into an IPAM-managed VNet — pass staticIp in the request body')
    }
    const isoMac = body.staticMac || generatePveMacAddress()
    const externalScanned = await scanUsedIpsForSubnet({
      conn,
      vdcPoolName: isoSubnet.pvePoolName,
      vnetPveName: isoSubnet.pveName,
      subnetId: isoSubnet.subnetId,
      connectionId: body.connectionId,
    })
    const { allocation: allocated, created } = await allocateIpTracked({
      vdcId: isoSubnet.vdcId,
      subnetId: isoSubnet.subnetId,
      vnetId: isoSubnet.vnetId,
      connectionId: body.connectionId,
      mac: isoMac,
      vmid: body.vmid,
      hostname: body.vmName || `vm-${body.vmid}`,
      hint: body.staticIp,
      externalIps: scannedToIntSet(externalScanned),
    })
    isoIpamAlloc = { subnetId: isoSubnet.subnetId, ip: allocated.ip }
    isoNetSpec = `${hw.networkModel}=${isoMac},bridge=${hw.networkBridge}${hw.vlanTag ? `,tag=${hw.vlanTag}` : ""}`
    // The pipeline releases what it reports here when the deploy fails, so
    // only report a row this deploy inserted: a pinned staticMac may already
    // hold its reservation, which a failed deploy must leave in place.
    if (created) onIpamAllocation?.(isoIpamAlloc)
  }

  const createParams = new URLSearchParams({
    vmid: String(body.vmid),
    name: body.vmName || `${image.slug}-${body.vmid}`,
    ostype: hw.ostype,
    cores: String(hw.cores),
    sockets: String(hw.sockets),
    memory: String(hw.memory),
    cpu: hw.cpu,
    scsihw: hw.scsihw,
    // Empty data disk (no import-from). Format defaults to qcow2 on
    // file-based storage; on block-based storage PVE picks raw automatically.
    [isoDiskKey]: `${body.storage}:${diskSizeGb}${dataDiskQosSuffix}`,
    net0: nicFirewall ? withNicFirewall(isoNetSpec, true) : isoNetSpec,
    // Boot ISO on the secondary IDE bus (PVE convention for install media).
    ide2: `${isoVolume},media=cdrom`,
    // CD-ROM first, fall back to the empty disk once the OS is installed.
    boot: `order=ide2;${isoDiskKey}`,
    // Graphical install — VNC console. Serial0/serial0 (used by cloud-init)
    // would leave Windows install with no usable display.
    vga: 'std',
    agent: hw.agent ? "1" : "0",
    // q35 is mandatory for OVMF and a sensible default for modern guests
    // (PCIe, NVMe, VirtIO 1.x). Forced silently per spec.
    machine: 'q35',
  })

  // Windows 11 setup refuses to install without TPM 2.0 (#181).
  if (hw.tpm) {
    createParams.set('tpmstate0', `${body.storage}:1,version=v2.0`)
  }

  if (useUefi) {
    createParams.set('bios', 'ovmf')
    // pre-enrolled-keys=1 ships the Microsoft Secure Boot keys into the
    // EFI vars from the start — required for Windows 11 / Server 2025.
    // efitype=4m matches OVMF_VARS_4M used by PVE.
    createParams.set('efidisk0', `${body.storage}:1,efitype=4m,pre-enrolled-keys=1`)
  }

  if (guestPool) {
    createParams.set('pool', guestPool)
  }

  const createResult = await pveFetch<any>(
    conn,
    `/nodes/${encodeURIComponent(body.node)}/qemu`,
    { method: "POST", body: createParams }
  )

  if (createResult) {
    await updateDeployment(deploymentId, "creating", { taskUpid: String(createResult) })
    await waitForTask(conn, body.node, String(createResult))
  }
  // roadmap#192: the deployed guest shows on the next reload.
  await refreshCachedGuests(body.connectionId, conn, { type: 'qemu', vmid: body.vmid })

  // ── Step 3: Done — VM stays stopped, user installs via console ──
  // HA keeps it stopped too: the user starts the installer when ready.
  const haError = body.ha ? await registerHaOrReason(conn, body.vmid, 'stopped') : null
  await updateDeployment(deploymentId, "completed", { taskUpid: null, ...(haError ? { error: haError } : {}) })

  const { audit } = await import("@/lib/audit")
  await audit({
    action: "create",
    category: "templates",
    resourceType: "vm",
    resourceId: String(body.vmid),
    resourceName: body.vmName || `${image.slug}-${body.vmid}`,
    details: {
      imageSlug: body.imageSlug,
      node: body.node,
      connectionId: body.connectionId,
      mode: 'iso',
      bios: useUefi ? 'ovmf' : 'seabios',
      tpm: !!hw.tpm,
      ...(body.ha ? { ha: !haError } : {}),
      ...targetAuditDetails(target),
    },
    status: "success",
  })
}

/** Register the new VM with the HA manager; the failure message, or null on success. */
async function registerHaOrReason(conn: any, vmid: number, state: 'started' | 'stopped'): Promise<string | null> {
  try {
    await registerHaResource(conn, vmid, state)
    return null
  } catch (err: any) {
    return `VM deployed, but high availability could not be enabled: ${err?.message || String(err)}`
  }
}

export const POST = withAudit({ category: "templates", resourceType: "template", action: "create" }, withPublicApiGuard("template-deploy", handlePost))
