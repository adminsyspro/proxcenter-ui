import { NextResponse, after } from "next/server"
import { licenseExcludedResponse } from "@/lib/api/response"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { getCurrentTenantId, DEFAULT_TENANT_ID } from "@/lib/tenant"
import { getTenantInfrastructureScope } from "@/lib/tenant/infraScope"
import { getAllowedNetworksForTenant, validateNetAgainstScope } from "@/lib/vdc/vnets"
import { copiedDeviceRefusal } from "@/lib/vdc/copiedDevices"
import { cpuHold, cpuToKeep, keepGuestCpu, type KeptCpu } from "@/lib/vdc/cpuKeep"
import { computeDemand, GuestDemandError } from "@/lib/vdc/guestDemand"
import { checkAndReserveVdcQuota, resolveVdcForTenant } from "@/lib/vdc/quota"
import { quotaUnverifiableResponse } from "@/lib/vdc/quotaHttp"
import { releaseWhenTaskStops } from "@/lib/gpu/vdcPending"
import { nicFirewallDrift } from "@/lib/vdc/nicFirewall"
import { beginProvisioning } from "@/lib/vdc/guestProvisioning"
import { askProxmox, holdGuestNics, type EndHold } from "@/lib/vdc/nicHold"
import { limitGuestNics, nicCorrections } from "@/lib/vdc/nativeVlan"
import { GUEST_TASK_WAIT } from "@/lib/proxmox/guestTask"
import { haStartsGuest } from "@/lib/proxmox/haRegistration"
import { waitForTask } from "@/lib/proxmox/tasks"
import { restampGuestDrives } from "@/lib/vdc/driveGuard"
import type { DriveQosCaps } from "@/lib/vdc/drives"
import { guardSessionGuest, parseGuestKey, type GuestTarget } from "@/lib/vdc/guestGuard"
import { safeLog } from "@/lib/log/sanitize"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { guestZoneTags, keepZoneTags, reservedZonePrefix, sameTags, zoneTagsHold, zoneTagsOf, type ZoneKeep } from "@/lib/microseg/zoneTags"

export const runtime = "nodejs"

type Params = {
  vmid: string // Format: connId:type:node:vmid
  snapname: string
}

// Same grammar as the creation route accepts, so the segment is a snapshot name.
const SNAPNAME_RE = /^[a-zA-Z0-9_-]+$/

/** Every segment is encoded, which leaves "." and ".." as they are: a name is checked against SNAPNAME_RE first. */
function snapshotPath({ type, node, vmid }: GuestTarget, snapname: string, suffix: string) {
  return `/nodes/${encodeURIComponent(node)}/${encodeURIComponent(type)}/${encodeURIComponent(vmid)}/snapshot/${encodeURIComponent(snapname)}/${suffix}`
}

async function getConnection(id: string) {
  // Use the shared helper so vDC tenants reach provider-owned connections
  // through their vDC scope instead of getting a tenant-scoped 404.
  try {
    return await getConnectionById(id)
  } catch {
    return null
  }
}

/**
 * POST /api/v1/guests/[vmid]/snapshots/[snapname]
 * Rollback vers un snapshot
 */
async function postHandler(
  req: Request,
  ctx: { params: Promise<Params> }
) {
  // What the snapshot's sizing draws on the vDC quota, held until the rollback ends.
  let releaseQuota = () => {}
  let endHold: EndHold | null = null
  try {
    const params = await ctx.params
    const key = parseGuestKey(params.vmid)
    if (!key.ok) return key.response
    const { connId, type, node, vmid } = key
    const snapname = params.snapname
    if (!SNAPNAME_RE.test(snapname)) {
      return NextResponse.json({ error: "Invalid snapshot name" }, { status: 400 })
    }

    // RBAC: Check vm.snapshot permission for rollback
    const resourceId = buildVmResourceId(connId, node, type, vmid)
    const denied = await checkPermission(PERMISSIONS.VM_SNAPSHOT, "vm", resourceId)

    if (denied) return denied

    const conn = await getConnection(connId)

    if (!conn) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    }

    const scopeDenied = await guardSessionGuest({ connectionId: connId, conn, type, node, vmid })
    if (scopeDenied) return scopeDenied

    // A rollback restores the guest's NICs verbatim. If the vDC's network
    // allocation changed since the snapshot (a VLAN pool revoked, perhaps
    // reassigned to another tenant), rolling back would put the guest back on a
    // network it may no longer use — potentially a neighbour's VLAN. Validate
    // the snapshot's NICs against the CURRENT allow-list and refuse a rollback
    // that would reintroduce a revoked network.
    const rollbackTenantId = await getCurrentTenantId()
    let rollbackNetworks: Awaited<ReturnType<typeof getAllowedNetworksForTenant>> = null
    if (rollbackTenantId !== DEFAULT_TENANT_ID) {
      const allowedNetworks = await getAllowedNetworksForTenant(rollbackTenantId, connId)
      rollbackNetworks = allowedNetworks
      if (allowedNetworks !== null) {
        let snapConfig: Record<string, unknown> = {}
        try {
          snapConfig = await pveFetch<Record<string, unknown>>(conn, snapshotPath(key, snapname, 'config'))
        } catch {
          return NextResponse.json({ error: 'Unable to verify the snapshot network scope' }, { status: 503 })
        }
        for (const [field, value] of Object.entries(snapConfig ?? {})) {
          if (!/^net\d+$/.test(field)) continue
          const verdict = validateNetAgainstScope(String(value ?? ''), allowedNetworks)
          if (verdict.ok === false) {
            return NextResponse.json(
              { error: `Rollback refused: snapshot interface ${field} is no longer authorised for this vDC (${verdict.error})` },
              { status: 403 },
            )
          }
        }
        // With its RAM the VM resumes inside the task, and HA starts a guest as
        // soon as it finds it stopped: both before its NICs can be limited.
        let runsOpen: string | null = null
        try {
          const open = Object.keys(await nicCorrections(conn, node, snapConfig ?? {}, allowedNetworks))
          if (open.length > 0 && (snapConfig?.vmstate || await haStartsGuest(conn, type, vmid))) runsOpen = open.join(', ')
        } catch {
          return NextResponse.json({ error: 'Unable to verify the snapshot network scope' }, { status: 503 })
        }
        if (runsOpen) {
          const why = snapConfig?.vmstate ? 'this snapshot holds the RAM' : 'this guest is under high availability'
          return NextResponse.json(
            { error: `Rollback refused: ${why} and the snapshot interface ${runsOpen} is not limited to the VLANs of this vDC. Ask your provider to roll it back.` },
            { status: 403 },
          )
        }
        // The NIC firewall flag is the provider's (#1539): a rollback must not
        // bring back a flag other than the one each interface carries now.
        let currentConfig: Record<string, unknown>
        try {
          currentConfig = await pveFetch<Record<string, unknown>>(conn, `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config`)
        } catch {
          return NextResponse.json({ error: 'Unable to verify the snapshot network scope' }, { status: 503 })
        }
        const drifted = Object.keys(nicFirewallDrift(snapConfig ?? {}, currentConfig ?? {}))
        if (drifted.length > 0) {
          return NextResponse.json(
            { error: `Rollback refused: the firewall of snapshot interface ${drifted.join(', ')} differs from the current one, and it is managed by your provider` },
            { status: 403 },
          )
        }
      }
    }

    // A rollback also brings back the devices of the host the guest had then,
    // which the provider may have taken back, and the vCPUs and the RAM of that
    // time, which the vDC may have given to other guests since.
    // The CPU settings the vDC locks stay the ones the guest has now.
    let keptCpu: KeptCpu | null = null
    if (rollbackTenantId !== DEFAULT_TENANT_ID) {
      try {
        const held = cpuHold(connId, vmid)
        const vdc = await resolveVdcForTenant(rollbackTenantId, connId, node)
        const [source, now] = vdc
          ? await Promise.all([snapshotPath(key, snapname, 'config'), `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config`]
              .map(path => pveFetch<Record<string, unknown>>(conn, path)))
          : [{}, {}]
        const deviceDenied = await copiedDeviceRefusal({ connectionId: connId, type: type === 'lxc' ? 'lxc' : 'qemu', source: source ?? {}, now })
        if (deviceDenied) return deviceDenied
        keptCpu = await cpuToKeep({ conn, connectionId: connId, node, type, vmid, policy: vdc?.computePolicy, now: now ?? {}, sources: [source ?? {}], held })
        if (vdc?.quota && (vdc.quota.maxVcpus !== null || vdc.quota.maxRamMb !== null)) {
          const check = await checkAndReserveVdcQuota(connId, vdc.poolName, vdc.quota, {
            type: 'config', target: computeDemand(type, source ?? {}),
          }, undefined, node, vmid)
          releaseQuota = check.release
          if (!check.allowed) {
            return NextResponse.json({ error: 'Quota exceeded', violations: check.violations }, { status: 409 })
          }
        }
      } catch (e: any) {
        if (e instanceof GuestDemandError) return NextResponse.json({ error: e.message }, { status: 400 })
        if (e?.message === 'NODE_NOT_AUTHORIZED') return NextResponse.json({ error: 'This node is not authorized for your vDC' }, { status: 403 })
        const unverifiable = quotaUnverifiableResponse(e)
        if (unverifiable) return unverifiable
        throw e
      }
    }

    // The snapshot brings its tags back: the guest keeps the micro-segmentation
    // zone the provider gives it now.
    let zoneKeep: ZoneKeep | null = null
    const zonePrefix = await reservedZonePrefix(connId)
    if (zonePrefix) {
      const configPath = `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config`
      try {
        const held = zoneTagsHold(connId, vmid)
        const [source, now] = await Promise.all([snapshotPath(key, snapname, 'config'), configPath].map(path => pveFetch<Record<string, unknown>>(conn, path)))
        const tags = guestZoneTags(connId, vmid, zonePrefix, now?.tags, held)
        if (!sameTags(zoneTagsOf(source?.tags, zonePrefix), tags)) {
          zoneKeep = { conn, connectionId: connId, vmid, taskNode: node, configPath, prefix: zonePrefix, tags }
        }
      } catch {
        return NextResponse.json({ error: 'Unable to verify the snapshot tags' }, { status: 503 })
      }
    }

    // Storage-tier QoS policies (Finding I1): a snapshot taken before a
    // storage policy existed re-applies its own drive lines verbatim on
    // rollback, potentially handing back self-chosen QoS on a now-policied
    // storage. Resolved eagerly (union scope, iaas only) ahead of the PVE
    // rollback call and reused by the post-rollback restamp after() block
    // below (cookies/request context die inside after()). The restamp is
    // best-effort by design (spec §5.3): a DB/scope failure here must not
    // turn a previously DB-free rollback into a 500, so it falls back to an
    // empty policies map (no restamp scheduled) rather than throwing.
    let rollbackPolicies: Map<string, DriveQosCaps> = new Map()
    try {
      const tenantId = await getCurrentTenantId()
      const infra = await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })
      rollbackPolicies = infra.kind === 'iaas' && infra.vdcScope
        ? (infra.vdcScope.storagePoliciesByConnection.get(connId) ?? new Map())
        : new Map()
    } catch (err: any) {
      console.warn(`[rollback-qos-stamp] scope resolution failed for vmid=${safeLog(vmid)}, restamp skipped: ${safeLog(err?.message ?? err)}`)
    }

    if (rollbackNetworks !== null) endHold = holdGuestNics(connId, vmid)
    const cpuTarget = {
      conn, connectionId: connId, vmid, taskNode: node,
      configPath: `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config`,
    }
    const result = await askProxmox(endHold, () => keepZoneTags(zoneKeep, () => keepGuestCpu(keptCpu, cpuTarget, () => pveFetch<string>(conn, snapshotPath(key, snapname, 'rollback'), {
      method: 'POST',
    }))))

    // A snapshot older than the native VLAN tag brings back a NIC open to every
    // VLAN of its shared bridge: limited again as soon as the task ends.
    if (rollbackNetworks !== null) {
      const networks = rollbackNetworks
      const end = endHold
      const logTag = `[rollback-network] vmid=${safeLog(vmid)}`
      const provisioned = beginProvisioning(connId, vmid, ['network'], { ttlMs: GUEST_TASK_WAIT.timeoutMs })
      after(async () => {
        try {
          if (result) await waitForTask(conn, node, String(result), GUEST_TASK_WAIT)
        } catch (err: any) {
          console.error(`${logTag} waitForTask failed: ${safeLog(err?.message ?? err)}`)
        }
        // Also after a failed task: the configuration may be the snapshot's.
        const error = await limitGuestNics({ conn, node, networks, logTag, configPath: `/nodes/${encodeURIComponent(node)}/${type}/${encodeURIComponent(vmid)}/config` })
        end?.(error)
        provisioned('network', error)
      })
    }

    if (result) {
      const release = releaseQuota
      releaseQuota = () => void releaseWhenTaskStops(conn, String(result), node, release).catch(() => undefined)
    }

    // ── Post-rollback storage-tier QoS restamp ──
    // qemu only: DATA_DISK_KEY_RE (inside restampGuestDrives) only matches
    // qemu drive keys, lxc mountpoints use a different shape entirely
    // (mirrors the clone/restore after() blocks).
    if (type === 'qemu' && rollbackPolicies.size > 0 && result) {
      const upid = String(result)
      const configPath = `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/config`
      const rollbackLogTag = `[rollback-qos-stamp] vmid=${safeLog(vmid)}`
      after(async () => {
        try {
          await waitForTask(conn, node, upid, GUEST_TASK_WAIT)
        } catch (err: any) {
          console.error(`${rollbackLogTag} waitForTask failed: ${safeLog(err?.message ?? err)}`)
          return
        }
        await restampGuestDrives({ conn, configPath, policies: rollbackPolicies, logTag: rollbackLogTag })
      })
    }

    // Audit
    const { audit } = await import("@/lib/audit")

    await audit({
      action: "restore",
      category: type === 'lxc' ? 'containers' : 'vms',
      resourceType: type,
      resourceId: vmid,
      details: { node, connectionId: connId, snapshotName: snapname },
    })

    return NextResponse.json({
      data: {
        success: true,
        upid: result,
        message: `Rollback to snapshot '${snapname}' started`,
      }
    })
  } catch (e: any) {
    endHold?.("rollback request interrupted")
    const excluded = licenseExcludedResponse(e)
    if (excluded) return excluded
    console.error("Snapshot rollback error:", e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  } finally {
    releaseQuota()
  }
}

/**
 * PUT /api/v1/guests/[vmid]/snapshots/[snapname]
 * Mettre à jour la description d'un snapshot
 * Body: { description: string }
 */
async function putHandler(
  req: Request,
  ctx: { params: Promise<Params> }
) {
  try {
    const params = await ctx.params
    const key = parseGuestKey(params.vmid)
    if (!key.ok) return key.response
    const { connId, type, node, vmid } = key
    const snapname = params.snapname
    if (!SNAPNAME_RE.test(snapname)) {
      return NextResponse.json({ error: "Invalid snapshot name" }, { status: 400 })
    }

    // RBAC: Check vm.snapshot permission
    const resourceId = buildVmResourceId(connId, node, type, vmid)
    const denied = await checkPermission(PERMISSIONS.VM_SNAPSHOT, "vm", resourceId)

    if (denied) return denied

    const body = await req.json()

    const { description } = body

    const conn = await getConnection(connId)

    if (!conn) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    }

    const scopeDenied = await guardSessionGuest({ connectionId: connId, conn, type, node, vmid })
    if (scopeDenied) return scopeDenied

    const formData = new URLSearchParams()

    formData.append('description', description || '')

    await pveFetch<any>(conn, snapshotPath(key, snapname, 'config'), {
      method: 'PUT',
      body: formData.toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      }
    })

    // Audit
    const { audit } = await import("@/lib/audit")

    await audit({
      action: "update",
      category: type === 'lxc' ? 'containers' : 'vms',
      resourceType: type,
      resourceId: vmid,
      details: { node, connectionId: connId, snapshotName: snapname, description },
    })

    return NextResponse.json({
      data: {
        success: true,
        message: `Snapshot '${snapname}' description updated`,
      }
    })
  } catch (e: any) {
    console.error("Snapshot update error:", e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const POST = withAudit({ category: "vms", resourceType: "snapshot", resourceParam: "snapname" }, withPublicApiGuard("vm-snapshot-rollback", postHandler))
export const PUT = withAudit({ category: "vms", resourceType: "snapshot", resourceParam: "snapname" }, withPublicApiGuard("vm-snapshot-update", putHandler))
