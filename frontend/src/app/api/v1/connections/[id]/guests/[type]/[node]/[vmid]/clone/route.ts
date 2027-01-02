import { NextResponse, after } from "next/server"
import { licenseExcludedResponse } from "@/lib/api/response"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { cloneVmSchema } from "@/lib/schemas"
import { refreshCachedGuests } from "@/lib/cache/guestSetRefresh"
import { getCurrentTenantId } from "@/lib/tenant"
import { resolveVdcForTenant, checkAndReserveVdcQuota } from "@/lib/vdc/quota"
import { hostpciEntries } from "@/lib/gpu/quota"
import { readQemuConfig } from "@/lib/gpu/guestConfigSource"
import { cloneContingentCheck, contingentRefusal, tenantAddsGpu } from "@/lib/gpu/vdcGuard"
import { holdVdcLock } from "@/lib/gpu/vdcLock"
import { releaseWhenTaskStops, reserveVdcGpus } from "@/lib/gpu/vdcPending"
import type { GpuDemand } from "@/lib/gpu/vdcQuota"
import { getAllowedNetworksForTenant, validateNetAgainstScope, parseBridgeFromNet, resolveSubnetForBridge } from "@/lib/vdc/vnets"
import { limitGuestNics } from "@/lib/vdc/nativeVlan"
import { syncIpamForVmConfig } from "@/lib/vdc/ipamSync"
import { stripMacFromNet } from "@/lib/vdc/ipamScan"
import { releaseAllocationsForVm } from "@/lib/vdc/ipam"
import { GUEST_TASK_WAIT } from "@/lib/proxmox/guestTask"
import { waitForTask } from "@/lib/proxmox/tasks"
import { checkVmidAgainstTenantRange } from "@/lib/tenant/vmidRange"
import { getTenantInfrastructureScope } from "@/lib/tenant/infraScope"
import { writableStoragesFor, readOnlyLibraryError } from "@/lib/vdc/scope"
import { restampGuestDrives } from "@/lib/vdc/driveGuard"
import { guardSessionGuest } from "@/lib/vdc/guestGuard"
import { beginProvisioning } from "@/lib/vdc/guestProvisioning"
import { askProxmox, endAfterFailedTask, holdGuestNics, type EndHold } from "@/lib/vdc/nicHold"
import { cpuHold, cpuToKeep, keepGuestCpu, type KeptCpu } from "@/lib/vdc/cpuKeep"
import { guestZoneTags, keepZoneTags, reservedZonePrefix, sameTags, zoneTagsHold, zoneTagsOf, type ZoneKeep } from "@/lib/microseg/zoneTags"
import { safeLog } from "@/lib/log/sanitize"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { driveStoragesOf, haPermissionDenied, nonSharedStorages, registerHaResource, HA_LOCAL_STORAGE_ERROR } from "@/lib/proxmox/haRegistration"
import { quotaUnverifiableResponse } from "@/lib/vdc/quotaHttp"
import { copiedDeviceRefusal } from "@/lib/vdc/copiedDevices"
import { computeDemand, copiedDiskDemand, GuestDemandError } from "@/lib/vdc/guestDemand"

export const runtime = "nodejs"

// POST /api/v1/connections/{id}/guests/{type}/{node}/{vmid}/clone
// Clone a VM or template
async function handler(
  req: Request,
  ctx: { params: Promise<{ id: string; type: string; node: string; vmid: string }> | { id: string; type: string; node: string; vmid: string } }
) {
  // GPUs of the clone (#672): the vDC lock is held from the contingent check
  // until PVE accepted the clone, then the GPUs stay reserved until its task ends.
  let releaseGpuLock: (() => void) | null = null
  let endHold: EndHold | null = null
  let gpuClone: { vdcId: string; demand: GpuDemand[] } | null = null
  // Quota of the clone (roadmap#265): reserved from the check until its task
  // ends, released here when the clone is not started.
  let releaseQuota: (() => void) | null = null
  try {
    const params = await Promise.resolve(ctx.params)
    const { id, type, node, vmid } = params as { id: string; type: string; node: string; vmid: string }

    if (!id || !type || !node || !vmid) {
      return NextResponse.json({ error: "Missing required parameters" }, { status: 400 })
    }

    if (type !== 'qemu' && type !== 'lxc') {
      return NextResponse.json({ error: "Type must be 'qemu' or 'lxc'" }, { status: 400 })
    }

    // RBAC: Check vm.clone permission
    const resourceId = buildVmResourceId(id, node, type, vmid)
    const denied = await checkPermission(PERMISSIONS.VM_CLONE, "vm", resourceId)

    if (denied) return denied

    const conn = await getConnectionById(id)

    // The clone SOURCE must be a guest of the tenant's pools: cloning a
    // provider template this way is what the catalog grants are for.
    const scopeDenied = await guardSessionGuest({ connectionId: id, conn, type, node, vmid })
    if (scopeDenied) return scopeDenied

    const rawBody = await req.json()

    const parseResult = cloneVmSchema.safeParse(rawBody)

    if (!parseResult.success) {
      return NextResponse.json(
        { error: "Invalid input", details: parseResult.error.flatten() },
        { status: 400 }
      )
    }

    const body = parseResult.data

    // vDC quota enforcement
    const tenantId = await getCurrentTenantId()

    // MSP VMID range: the clone target vmid must obey the tenant range.
    const vmidRangeCheck = await checkVmidAgainstTenantRange(tenantId, Number(body.newid))
    if (!vmidRangeCheck.ok) {
      return NextResponse.json({ error: vmidRangeCheck.error }, { status: vmidRangeCheck.status ?? 400 })
    }

    // Storage-tier scope (spec §5.3): resolve the union scope ONCE, ahead of
    // the PVE clone call, and reuse it for the post-clone QoS restamp after()
    // block below. Cookies/request context die inside after(), so anything
    // scope-dependent must be captured eagerly here.
    const infra = await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })
    const isIaas = infra.kind === 'iaas'
    const iaasScope = isIaas ? infra.vdcScope : null
    if (isIaas && !iaasScope) {
      return NextResponse.json({ error: 'Tenant vDC scope not resolved' }, { status: 403 })
    }
    if (isIaas && body.storage) {
      // Clone target: a write, so a read-only ISO library (#894) is refused
      // even though the tenant can see it.
      const allowed = writableStoragesFor(iaasScope!, id)
      if (!allowed.has(body.storage)) {
        const visible = iaasScope!.storagesByConnection.get(id)?.has(body.storage)
        return NextResponse.json(
          { error: visible ? readOnlyLibraryError(body.storage) : `Storage "${body.storage}" is not authorised for this tenant.` }, { status: 403 })
      }
    }

    let vdcPoolName: string | null = null
    // The CPU settings the vDC locks, which the copy takes as its source has them now.
    let keptCpu: KeptCpu | null = null
    // The snapshot a vDC tenant clones, next to its guest as it is now.
    let clonedSnapshot: { config: Record<string, unknown>; guest: Record<string, unknown> } | null = null
    try {
      const vdcInfo = await resolveVdcForTenant(tenantId, id, node)

      if (vdcInfo) {
        // The clone may land on another node: one of the vDC as well.
        if (body.target && body.target !== node) await resolveVdcForTenant(tenantId, id, body.target)

        // Fetch source VM config to estimate resources for the clone
        const sourcePath = `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config`
        const held = cpuHold(id, vmid)
        const guestConfig = await pveFetch<any>(conn, sourcePath)
        // A clone of a snapshot takes the disks and the sizing of that time.
        const vmConfig = body.snapname
          ? await pveFetch<any>(conn, `${sourcePath}?snapshot=${encodeURIComponent(body.snapname)}`)
          : guestConfig
        if (body.snapname) clonedSnapshot = { config: vmConfig ?? {}, guest: guestConfig ?? {} }
        // A guest waiting for its next start has two sizes, and two sets of
        // devices: the clone is judged on both.
        const sources = clonedSnapshot ? [vmConfig ?? {}] : [vmConfig ?? {}, (await pveFetch<any>(conn, `${sourcePath}?current=1`)) ?? {}]
        for (const source of sources) {
          const deviceDenied = await copiedDeviceRefusal({ connectionId: id, type, source, now: { args: guestConfig?.args }, gpuNode: node })
          if (deviceDenied) return deviceDenied
        }
        keptCpu = await cpuToKeep({
          conn, connectionId: id, node, type, vmid, policy: vdcInfo.computePolicy, now: guestConfig ?? {}, sources, held,
        })
        const sizes = sources.map(source => computeDemand(type, source))
        const vcpus = sizes.some(size => size.vcpus === null) ? null : Math.max(...sizes.map(size => size.vcpus ?? 0))
        const ramMb = Math.max(...sizes.map(size => size.ramMb))
        if (vcpus === null && vdcInfo.quota?.maxVcpus != null) {
          return NextResponse.json({ error: 'This container has no CPU count: set one (cores) to clone it in a vDC that limits its vCPUs.' }, { status: 400 })
        }

        // A linked clone counts at its virtual size, as the usage counts it
        // once created: it may grow to that size.
        const disks = copiedDiskDemand(type, sources, body.storage || undefined)

        const quotaCheck = await checkAndReserveVdcQuota(id, vdcInfo.poolName, vdcInfo.quota, {
          type: 'clone',
          addVcpus: vcpus ?? 1,
          addRamMb: ramMb,
          addVms: 1,
          addStorageMb: disks.totalMb,
          addStorageMbByStorage: Object.keys(disks.byStorage).length > 0 ? disks.byStorage : undefined,
        }, vdcInfo.storagePolicies, node, String(body.newid))
        releaseQuota = quotaCheck.release

        if (!quotaCheck.allowed) {
          return NextResponse.json({
            error: 'Quota exceeded',
            violations: quotaCheck.violations,
            currentUsage: quotaCheck.currentUsage,
          }, { status: 409 })
        }

        // GPUs (#672): the clone keeps the GPUs of its source, each drawn on
        // the line of its profile in the vDC contingent. PVE clones the
        // current config: a GPU released while the source runs (a pending
        // delete, absent from the config read above) goes with the clone.
        const sourceGpus = type === 'qemu' ? hostpciEntries(clonedSnapshot?.config ?? (await readQemuConfig(conn, node, vmid)) ?? vmConfig) : {}
        // A source the cached collection cannot judge goes to the fresh check.
        if (type === 'qemu' && await tenantAddsGpu(id, node, sourceGpus, {}) !== 'none') {
          releaseGpuLock = await holdVdcLock(vdcInfo.vdcId)
          const gpuCheck = await cloneContingentCheck(vdcInfo.vdcId, id, vdcInfo.poolName, node, sourceGpus)
          if (gpuCheck.ok === false) return contingentRefusal(gpuCheck)
          if (gpuCheck.demand.length > 0) gpuClone = { vdcId: vdcInfo.vdcId, demand: gpuCheck.demand }
        }

        // Remember pool name for formData injection below
        vdcPoolName = vdcInfo.poolName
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

    // Phase 4b: enforce the network allow-list (bridge name + VLAN tag/trunks)
    const allowedNetworks = await getAllowedNetworksForTenant(tenantId, id)
    if (allowedNetworks !== null) {
      for (const key of Object.keys(body || {})) {
        if (!/^net\d+$/.test(key)) continue
        const verdict = validateNetAgainstScope(String(body[key] || ""), allowedNetworks)
        if (verdict.ok === false) return NextResponse.json({ error: verdict.error }, { status: 403 })
      }
      // As a rollback: a snapshot does not bring back a network the vDC no
      // longer has. A card its guest still carries is nothing new.
      for (const [key, value] of Object.entries(clonedSnapshot?.config ?? {})) {
        if (!/^net\d+$/.test(key) || value === clonedSnapshot?.guest[key]) continue
        const verdict = validateNetAgainstScope(String(value ?? ''), allowedNetworks)
        if (verdict.ok === false) return NextResponse.json({ error: verdict.error }, { status: 403 })
      }
    }

    // ── IPAM-managed clone hardening (qemu only) ──
    // PVE's clone keeps the source MACs by default, which would create both a
    // network-level MAC collision AND an IPAM (subnet, mac) UNIQUE collision
    // when allocating for the new vmid. If the source has any NIC on an
    // IPAM-managed VNet, the after() block below regenerates those MACs once
    // the clone task finishes, then allocates fresh IPs for the new MACs.
    let cloneTouchesIpam = false
    if (type === 'qemu') {
      try {
        const sourceConfig = await pveFetch<any>(
          conn,
          `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/config`
        )
        for (const k of Object.keys(sourceConfig || {})) {
          if (!/^net\d+$/.test(k)) continue
          const bridge = parseBridgeFromNet(String(sourceConfig[k] || ''))
          if (bridge && await resolveSubnetForBridge(id, bridge)) {
            cloneTouchesIpam = true
            break
          }
        }
      } catch { /* tolerate — fall through, sync will detect drift later */ }
    }

    // HA on the clone (#181): same rights as the HA tab, and every disk of
    // the clone on shared storage. Without a target storage the clone keeps
    // the source's storages (always for a linked clone).
    if (body.ha) {
      const haDenied = await haPermissionDenied(id)
      if (haDenied) return haDenied
      let haStorages: string[]
      if (body.storage) {
        haStorages = [body.storage]
      } else {
        const sourceConfig = await pveFetch<any>(conn, `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config`)
        haStorages = driveStoragesOf(sourceConfig)
      }
      if ((await nonSharedStorages(conn, haStorages)).length > 0) {
        return NextResponse.json({ error: HA_LOCAL_STORAGE_ERROR }, { status: 400 })
      }
    }

    // Proxmox copies the tags, those of the snapshot when one is cloned: the
    // copy takes the micro-segmentation zone its source has now.
    let zoneKeep: ZoneKeep | null = null
    const zonePrefix = await reservedZonePrefix(id)
    if (zonePrefix) {
      const sourcePath = `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config`
      const held = zoneTagsHold(id, vmid)
      const now = await pveFetch<any>(conn, sourcePath)
      const copied = body.snapname ? await pveFetch<any>(conn, `${sourcePath}?snapshot=${encodeURIComponent(body.snapname)}`) : now
      const tags = guestZoneTags(id, vmid, zonePrefix, now?.tags, held)
      if (!sameTags(zoneTagsOf(copied?.tags, zonePrefix), tags)) {
        zoneKeep = {
          conn, connectionId: id, vmid: String(body.newid), taskNode: node, prefix: zonePrefix, tags,
          configPath: `/nodes/${encodeURIComponent(String(body.target || node))}/${type}/${encodeURIComponent(String(body.newid))}/config`,
        }
      }
    }

    // Construire l'URL Proxmox pour le clone
    const endpoint = `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/clone`

    // Convertir le body en format URL-encoded (Proxmox attend ce format)
    const formData = new URLSearchParams()

    for (const [key, value] of Object.entries(body)) {
      if (key === 'full') continue // normalized below to a canonical 1/0
      if (key === 'ha') continue // ProxCenter-only, applied after the clone
      // pct clone names the copy `hostname` and has no image format.
      if (type === 'lxc' && key === 'format') continue
      if (value !== undefined && value !== null && value !== '') {
        formData.append(type === 'lxc' && key === 'name' ? 'hostname' : key, String(value))
      }
    }

    // PVE's clone API branches its parameter schema on `full`: a full clone
    // accepts storage/format, a linked clone rejects them. Send a canonical
    // 1/0 so a JS boolean (which stringifies to "true"/"false") can't land in
    // the linked-clone branch and trip "property is not defined in schema".
    const isFullClone = body.full === true || body.full === 1
    if (body.full !== undefined) {
      formData.set('full', isFullClone ? '1' : '0')
    }

    // Force pool assignment if tenant has a vDC
    if (vdcPoolName) {
      formData.set('pool', vdcPoolName)
    }

    // NB: PVE clones keep the source MACs. We do NOT use the clone API's
    // `unique` flag to regenerate them — it isn't portable (older PVE builds
    // reject it as an unknown property). For IPAM-managed NICs the MACs are
    // instead regenerated post-clone in the after() block below.

    // Appeler l'API Proxmox pour cloner la VM
    if (allowedNetworks !== null && body.newid) endHold = holdGuestNics(id, body.newid)
    const cpuTarget = {
      conn, connectionId: id, vmid: String(body.newid), taskNode: node,
      configPath: `/nodes/${encodeURIComponent(String(body.target || node))}/${type}/${encodeURIComponent(String(body.newid))}/config`,
    }
    const result = await askProxmox(endHold, () => keepZoneTags(zoneKeep, () => keepGuestCpu(keptCpu, cpuTarget, () => pveFetch<any>(conn, endpoint, {
      method: "POST",
      body: formData.toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      }
    }))))

    // roadmap#192: one read of this connection patches the cached inventories
    // with the new guest, instead of a full fan-out per tenant on the next read.
    await refreshCachedGuests(id, conn, body.newid ? { type, vmid: body.newid } : undefined)

    // The clone task runs on the source node, also for a clone to another
    // node, and its status is only known there.
    const taskNode = node

    // The clone writes its hostpciN and joins the pool from inside its task:
    // its quota and its GPUs stay reserved until the task is seen stopped
    // (one wait for both), then the lock goes.
    const taskReleases: Array<() => void> = []
    if (releaseQuota) {
      taskReleases.push(releaseQuota)
      releaseQuota = null
    }
    if (gpuClone) taskReleases.push(reserveVdcGpus(gpuClone.vdcId, String(body.newid), gpuClone.demand))
    if (taskReleases.length > 0) {
      const taskUpid = String(result || '')
      const releaseAll = () => taskReleases.forEach(release => release())
      if (taskUpid) after(() => releaseWhenTaskStops(conn, taskUpid, taskNode, releaseAll))
      else releaseAll()
    }
    releaseGpuLock?.()
    releaseGpuLock = null

    // What the clone still goes through once its task ended (roadmap#265):
    // the config read reports it, so an API client waits before writing.
    const clonePolicies = isIaas ? (iaasScope!.storagePoliciesByConnection.get(id) ?? new Map()) : new Map()
    const cloneTouchesIpamQemu = cloneTouchesIpam && type === 'qemu' && !!body.newid
    const provisioned = body.newid
      ? beginProvisioning(id, String(body.newid), [
          ...(cloneTouchesIpamQemu ? ['ipam'] : []),
          ...(clonePolicies.size > 0 ? ['qos'] : []),
          ...(allowedNetworks !== null ? ['network'] : []),
          ...(body.ha ? ['ha'] : []),
        ], { ttlMs: GUEST_TASK_WAIT.timeoutMs })
      : () => {}

    // ── Post-clone network limits ──
    // Proxmox copies the NICs of the source as they are: one without a tag
    // would get every VLAN of a shared bridge, one outside the vDC would stay
    // on a network this tenant is not given.
    if (allowedNetworks !== null && body.newid) {
      const cloneNode = String(body.target || node)
      const networkPath = `/nodes/${encodeURIComponent(cloneNode)}/${type}/${encodeURIComponent(String(body.newid))}/config`
      const networkUpid = String(result || '')
      after(async () => {
        let networkError: string | undefined
        try {
          if (networkUpid) await waitForTask(conn, taskNode, networkUpid, GUEST_TASK_WAIT)
          networkError = await limitGuestNics({
            conn, node: cloneNode, networks: allowedNetworks,
            configPath: networkPath,
            logTag: `[clone-network] vmid=${safeLog(body.newid)}`,
          })
        } catch (err: any) {
          networkError = `clone task: ${err?.message ?? err}`
          if (endHold) await endAfterFailedTask(endHold, conn, networkPath, networkError)
          console.error(`[clone-network] vmid=${safeLog(body.newid)} not limited: ${safeLog(networkError)}`)
        } finally {
          endHold?.(networkError)
          provisioned('network', networkError)
        }
      })
    }

    // ── Post-clone IPAM sync ──
    // The clone runs as a PVE task (UPID returned in `result`). We schedule
    // the IPAM reconciliation in after() so the HTTP response goes back to
    // the client immediately and the sync runs once PVE actually finished
    // cloning. Failures are logged + auto-rollback'd; we don't try to roll
    // back the clone itself (data loss risk).
    if (cloneTouchesIpamQemu) {
      const newVmid = Number(body.newid)
      const upid = String(result || '')
      const cloneNode = String(body.target || node)
      const cloneName = body.name ? String(body.name) : null

      const cloneConfigPath = `/nodes/${encodeURIComponent(cloneNode)}/qemu/${encodeURIComponent(String(newVmid))}/config`

      after(async () => {
        let ipamError: string | undefined
        try {
          if (upid) await waitForTask(conn, taskNode, upid, GUEST_TASK_WAIT)
          let cloneConfig = await pveFetch<any>(conn, cloneConfigPath)

          // ── Regenerate MACs on IPAM-managed NICs ──
          // The clone inherited the source MACs. For NICs on an IPAM-managed
          // VNet that collides at L2 and on the (subnet, mac) UNIQUE constraint
          // the sync below would hit, so strip the pinned MAC and let PVE
          // assign a fresh one, then re-read the config before allocating.
          const macPatch = new URLSearchParams()
          const managedSlots: string[] = []
          for (const k of Object.keys(cloneConfig || {})) {
            if (!/^net\d+$/.test(k)) continue
            const val = String(cloneConfig[k] || '')
            const bridge = parseBridgeFromNet(val)
            if (bridge && await resolveSubnetForBridge(id, bridge)) {
              macPatch.set(k, stripMacFromNet(val))
              managedSlots.push(k.slice(3))
            }
          }
          if (Array.from(macPatch.keys()).length > 0) {
            await pveFetch<any>(conn, cloneConfigPath, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: macPatch.toString(),
            })
            cloneConfig = await pveFetch<any>(conn, cloneConfigPath)
          }

          // The ipconfigN of a managed NIC is the source's address, held by
          // the source: handed to the allocator as a wish it fails the whole
          // sync and the clone kept that address (roadmap#265). Without it the
          // allocator picks a free one and the override below writes it.
          const cloneAfter = { ...cloneConfig }
          for (const slot of managedSlots) delete cloneAfter[`ipconfig${slot}`]
          const sync = await syncIpamForVmConfig({
            before: null,
            after: cloneAfter,
            conn,
            connectionId: id,
            vmid: newVmid,
            hostname: cloneName ?? cloneConfig?.name ?? null,
          })

          // Push any ipconfigN corrections back to the clone so cloud-init
          // sees the freshly allocated IP — without this the clone would
          // boot with the source's ip baked in and collide on the wire.
          if (Object.keys(sync.bodyOverrides).length > 0) {
            const patch = new URLSearchParams()
            for (const [k, v] of Object.entries(sync.bodyOverrides)) patch.set(k, v)
            try {
              await pveFetch<any>(conn, cloneConfigPath, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: patch.toString(),
              })
            } catch (err: any) {
              console.error(`[clone-ipam-sync] PVE PUT config failed for vmid=${newVmid}: ${err?.message ?? err}`)
              ipamError = `the clone config could not take its addresses: ${err?.message ?? err}`
              try { await sync.rollback() } catch { /* tolerate */ }
              try { await releaseAllocationsForVm(id, newVmid) } catch { /* tolerate */ }
            }
          }
        } catch (err: any) {
          console.error(`[clone-ipam-sync] post-clone IPAM sync failed for vmid=${body.newid}: ${err?.message ?? err}`)
          ipamError = String(err?.message ?? err)
          // Best-effort cleanup so a failed sync doesn't leak partial
          // allocations. The clone itself stays, data loss > drift.
          try { await releaseAllocationsForVm(id, newVmid) } catch { /* tolerate */ }
        } finally {
          provisioned('ipam', ipamError)
        }
      })
    }

    // ── Post-clone storage-tier QoS restamp ──
    // Storage policies are resolved once above (pre-PVE-call) since after()
    // runs outside the request context. Separate from the IPAM after() block
    // above: gated on the tenant actually having tier policies, runs its own
    // waitForTask on the clone's UPID, and only PUTs if something changed.
    if (clonePolicies.size > 0 && body.newid) {
      const stampNode = String(body.target || node)
      const stampPath = `/nodes/${encodeURIComponent(stampNode)}/${type}/${encodeURIComponent(String(body.newid))}/config`
      const stampUpid = String(result || '')
      const cloneLogTag = `[clone-qos-stamp] vmid=${safeLog(body.newid)}`
      after(async () => {
        try {
          if (stampUpid) await waitForTask(conn, taskNode, stampUpid, GUEST_TASK_WAIT)
        } catch (err: any) {
          console.error(`${cloneLogTag} waitForTask failed: ${safeLog(err?.message ?? err)}`)
          provisioned('qos', `the clone task did not end: ${err?.message ?? err}`)
          return
        }
        try {
          await restampGuestDrives({
            conn, configPath: stampPath, policies: clonePolicies, logTag: cloneLogTag,
          })
          provisioned('qos')
        } catch (err: any) {
          provisioned('qos', String(err?.message ?? err))
          throw err
        }
      })
    }

    // ── Post-clone HA registration ──
    // The clone holds a lock until PVE finishes copying: register it only
    // once the task is done, so HA never tries to start a half-cloned guest.
    // The task runs on the source node, even when the clone lands on another
    // one (#1293): waiting on the target failed and left the clone off HA.
    if (body.ha && body.newid) {
      const haUpid = String(result || '')
      const haVmid = Number(body.newid)
      after(async () => {
        try {
          if (haUpid) await waitForTask(conn, taskNode, haUpid, GUEST_TASK_WAIT)
          await registerHaResource(conn, haVmid, 'started', type as 'qemu' | 'lxc')
          provisioned('ha')
        } catch (err: any) {
          console.error(`[clone-ha] vmid=${safeLog(haVmid)} HA registration failed: ${safeLog(err?.message ?? err)}`)
          provisioned('ha', String(err?.message ?? err))
        }
      })
    }

    // Audit
    const { audit } = await import("@/lib/audit")

    await audit({
      action: "clone",
      category: type === 'lxc' ? 'containers' : 'vms',
      resourceType: type,
      resourceId: vmid,
      details: { node, connectionId: id, newVmId: body.newid, newName: body.name, ...(body.ha ? { ha: true } : {}) },
    })

    return NextResponse.json({
      data: result,
      message: `Clone operation started`
    })
  } catch (e: any) {
    endHold?.('clone request interrupted')
    const excluded = licenseExcludedResponse(e)
    if (excluded) return excluded
    console.error('Error cloning VM:', e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  } finally {
    releaseGpuLock?.()
    releaseQuota?.()
  }
}

export const POST = withAudit({ category: "vms", resourceType: "guest", resourceTypeParam: "type", resourceParam: "vmid", action: "clone" }, withPublicApiGuard("vm-clone", handler))
