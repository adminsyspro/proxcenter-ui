import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildNodeResourceId, buildStorageResourceId, PERMISSIONS } from "@/lib/rbac"
import { getCurrentTenantId, DEFAULT_TENANT_ID } from "@/lib/tenant"
import { getTenantInfrastructureScope } from "@/lib/tenant/infraScope"
import { writableStoragesFor, readOnlyLibraryError } from "@/lib/vdc/scope"
import { checkTenantGuestsScope } from "@/lib/vdc/guestScope"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { vdcBackupQuotaRefusal } from "@/lib/vdc/backupUsage"
import { zoneTagsBusy, zoneTagsHeld } from "@/lib/microseg/zoneTags"
import { cpuBusy, cpuHeld } from "@/lib/vdc/cpuKeep"

export const runtime = "nodejs"

// POST /api/v1/connections/{id}/nodes/{node}/vzdump
// Lance une sauvegarde de VM/CT
async function handler(
  req: Request,
  ctx: { params: Promise<{ id: string; node: string }> }
) {
  try {
    const { id, node } = await ctx.params

    // RBAC: Check backup permission
    const resourceId = buildNodeResourceId(id, node)
    const denied = await checkPermission(PERMISSIONS.VM_BACKUP, "node", resourceId)

    if (denied) return denied

    const body = await req.json()
    const { vmid, storage, mode = 'snapshot', compress = 'zstd', notes } = body

    if (!vmid) {
      return NextResponse.json({ error: "VMID is required" }, { status: 400 })
    }

    if (!storage) {
      return NextResponse.json({ error: "Storage is required" }, { status: 400 })
    }

    // Proxmox backs a guest up once per mention ("vzdump 100 100" makes two
    // backups): each guest is kept once, for the request and for the quota.
    const vmids = [...new Set(String(vmid).split(',').map(s => s.trim()).filter(Boolean))]

    // The destination is judged on its own (issue #921): a connection grant of
    // vm.backup covers every storage of the cluster, a `storage` scope covers
    // the one it names, a node or vm grant covers the guest but no storage.
    const storageDenied = await checkPermission(PERMISSIONS.VM_BACKUP, "storage", buildStorageResourceId(id, String(storage)))

    if (storageDenied) return storageDenied

    const conn = await getConnectionById(id)

    const tenantId = await getCurrentTenantId()
    if (tenantId && tenantId !== DEFAULT_TENANT_ID) {
      const infra = await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })
      if (infra.kind === 'iaas' && infra.vdcScope) {
        // A backup is a write: a read-only ISO library (#894) is visible to
        // the tenant but never a valid destination.
        const allowed = writableStoragesFor(infra.vdcScope, id)
        if (!allowed.has(storage)) {
          const visible = infra.vdcScope.storagesByConnection.get(id)?.has(storage)
          return NextResponse.json(
            { error: visible ? readOnlyLibraryError(storage) : `Storage "${storage}" is not authorised for this tenant.` },
            { status: 403 },
          )
        }
        // Ownership: the storage permission above covers the DESTINATION, not
        // the guests. Without this a tenant could back up a neighbour's VM on a
        // shared node (then read its disk via restore). Every named vmid must
        // sit inside the tenant's vDC, and "all" is never a tenant request.
        if (body.all !== undefined && String(body.all) !== '0') {
          return NextResponse.json({ error: 'A tenant backup must name its own guests, not "all".' }, { status: 403 })
        }
        const guestDenied = await checkTenantGuestsScope(tenantId, conn, id, null, null, vmids, true, infra)
        if (guestDenied) return guestDenied
        // Backup quota of the vDC (maxBackups): one backup per guest named.
        const quotaDenied = await vdcBackupQuotaRefusal(tenantId, id, conn, vmids.length, storage)
        if (quotaDenied) return quotaDenied
      }
    }

    // Proxmox would take the request, then fail its task.
    const destinations = await pveFetch<{ storage: string }[]>(conn, `/nodes/${encodeURIComponent(node)}/storage?content=backup`)
    if (Array.isArray(destinations) && !destinations.some(s => s.storage === storage)) {
      return NextResponse.json({ error: `Storage "${storage}" does not take backups on this node.` }, { status: 400 })
    }

    // Its tags are not its own yet, and the backup would lock it.
    if (vmids.some(guest => zoneTagsHeld(id, guest))) return zoneTagsBusy()
    if (vmids.some(guest => cpuHeld(id, guest))) return cpuBusy()

    // Construire les paramètres pour vzdump
    const vzdumpParams: Record<string, any> = {
      vmid: vmids.join(','),
      storage: storage,
      mode: mode,
      compress: compress,
    }
    
    if (notes) {
      // PVE rejects the bare `notes` key with "property is not defined in
      // schema". The vzdump endpoint takes `notes-template`, a string that
      // PVE expands (placeholders like {{guestname}}, {{node}}) and attaches
      // to the resulting backup as a free-form note. We pass the user's text
      // verbatim — no placeholders means PVE just stores it as-is.
      vzdumpParams['notes-template'] = notes
    }
    
    // Appeler l'API Proxmox vzdump
    const result = await pveFetch<string>(
      conn,
      `/nodes/${encodeURIComponent(node)}/vzdump`,
      {
        method: 'POST',
        body: new URLSearchParams(
          Object.entries(vzdumpParams).map(([k, v]) => [k, String(v)])
        ).toString(),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    )
    
    // Audit
    const { audit } = await import("@/lib/audit")

    await audit({
      action: "backup",
      category: "backups",
      resourceType: "vm",
      resourceId: String(vmid),
      details: { node, connectionId: id, storage, mode },
    })

    return NextResponse.json({
      success: true,
      data: result,
      message: `Backup of VM ${vmid} started`
    })
  } catch (e: any) {
    console.error('Error creating backup:', e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const POST = withAudit({ category: "backups", resourceType: "node", resourceParam: "node", action: "backup" }, withPublicApiGuard("vm-backup-now", handler))
