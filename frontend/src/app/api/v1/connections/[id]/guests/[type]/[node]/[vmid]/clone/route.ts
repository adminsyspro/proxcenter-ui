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
import { syncIpamForVmConfig } from "@/lib/vdc/ipamSync"
import { stripMacFromNet } from "@/lib/vdc/ipamScan"
import { releaseAllocationsForVm } from "@/lib/vdc/ipam"
import { waitForTask } from "@/lib/proxmox/tasks"
import { parseMemoryProperty } from "@/lib/proxmox/memoryProperty"
import { checkVmidAgainstTenantRange } from "@/lib/tenant/vmidRange"
import { getTenantInfrastructureScope } from "@/lib/tenant/infraScope"
import { writableStoragesFor, readOnlyLibraryError } from "@/lib/vdc/scope"
import {
  DATA_DISK_KEY_RE, LXC_DISK_KEY_RE, parseDriveString, parsePveSizeToMb,
} from "@/lib/vdc/drives"
import { restampGuestDrives } from "@/lib/vdc/driveGuard"
import { guardSessionGuest } from "@/lib/vdc/guestGuard"
import { beginProvisioning } from "@/lib/vdc/guestProvisioning"
import { safeLog } from "@/lib/log/sanitize"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { driveStoragesOf, haPermissionDenied, nonSharedStorages, registerHaResource, HA_LOCAL_STORAGE_ERROR } from "@/lib/proxmox/haRegistration"
import { quotaUnverifiableResponse } from "@/lib/vdc/quotaHttp"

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
    try {
      const vdcInfo = await resolveVdcForTenant(tenantId, id, node)

      if (vdcInfo) {
        // Fetch source VM config to estimate resources for the clone
        const vmConfig = await pveFetch<any>(
          conn,
          `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config`
        )
        const vcpus = (vmConfig?.cores || 1) * (vmConfig?.sockets || 1)
        // PVE sends `memory` as a property string ("2048", "current=2048"):
        // added raw to the vDC usage it concatenated (5760 + "256" = "5760256") and
        // refused the clone as soon as the vDC already used some RAM.
        const ramMb = parseMemoryProperty(vmConfig?.memory).current || 512

        // PVE forces a full clone for non-template sources regardless of the
        // `full` param, so metering only on body.full would undercount.
        const isFullCloneReq = body.full === true || body.full === 1 || vmConfig?.template !== 1
        const addByStorage: Record<string, number> = {}
        let addMb = 0
        if (isFullCloneReq) {
          for (const [k, v] of Object.entries(vmConfig || {})) {
            if (!DATA_DISK_KEY_RE.test(k) && !LXC_DISK_KEY_RE.test(k)) continue
            const parsed = parseDriveString(String(v ?? ''))
            if (parsed.ok === false || parsed.drive.storage === null) continue
            const sizeOpt = parsed.drive.opts.find(([ok]) => ok === 'size')?.[1]
            const mb = sizeOpt ? parsePveSizeToMb(sizeOpt) : 0
            if (mb <= 0) continue
            const target = typeof body.storage === 'string' && body.storage ? body.storage : parsed.drive.storage
            addByStorage[target] = (addByStorage[target] ?? 0) + mb
            addMb += mb
          }
        }

        const quotaCheck = await checkAndReserveVdcQuota(id, vdcInfo.poolName, vdcInfo.quota, {
          type: 'clone',
          addVcpus: vcpus,
          addRamMb: ramMb,
          addVms: 1,
          addStorageMb: addMb,
          addStorageMbByStorage: Object.keys(addByStorage).length > 0 ? addByStorage : undefined,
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
        const sourceGpus = type === 'qemu' ? hostpciEntries((await readQemuConfig(conn, node, vmid)) ?? vmConfig) : {}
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
    const result = await pveFetch<any>(conn, endpoint, {
      method: "POST",
      body: formData.toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      }
    })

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
          ...(body.ha ? ['ha'] : []),
        ])
      : () => {}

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
          if (upid) await waitForTask(conn, taskNode, upid)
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
          if (stampUpid) await waitForTask(conn, taskNode, stampUpid)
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
          if (haUpid) await waitForTask(conn, taskNode, haUpid, { acceptWarnings: true })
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
