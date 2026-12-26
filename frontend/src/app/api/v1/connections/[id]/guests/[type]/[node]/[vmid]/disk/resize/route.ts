import { NextResponse } from "next/server"
import { licenseExcludedResponse } from "@/lib/api/response"

import { pveFetch } from "@/lib/proxmox/client"
import { invalidateGuestDiskTotal } from "@/lib/inventory/guestDiskTotals"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { resizeDiskSchema } from "@/lib/schemas"
import { getCurrentTenantId } from '@/lib/tenant'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'
import { writableStoragesFor } from '@/lib/vdc/scope'
import { resolveVdcForTenant, checkAndReserveVdcQuota } from '@/lib/vdc/quota'
import { releaseWhenTaskStops } from '@/lib/gpu/vdcPending'
import { parseDriveString, resizeDeltaMb } from '@/lib/vdc/drives'
import { guardSessionGuest } from '@/lib/vdc/guestGuard'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { withAudit } from "@/lib/audit/withAudit"
import { quotaUnverifiableResponse } from "@/lib/vdc/quotaHttp"

export const runtime = "nodejs"

// POST /api/v1/connections/{id}/guests/{type}/{node}/{vmid}/disk/resize
// Redimensionne un disque (agrandissement uniquement)
async function handler(
  req: Request,
  ctx: { params: Promise<{ id: string; type: string; node: string; vmid: string }> }
) {
  // The storage this growth draws on the vDC quota, held until PVE has written it.
  let releaseQuota = () => {}
  try {
    const { id, type, node, vmid } = await ctx.params

    const resourceId = buildVmResourceId(id, node, type, vmid)
    const denied = await checkPermission(PERMISSIONS.VM_CONFIG_HARDWARE, "vm", resourceId)

    if (denied) return denied

    const rawBody = await req.json()
    const parseResult = resizeDiskSchema.safeParse(rawBody)

    if (!parseResult.success) {
      return NextResponse.json(
        { error: "Invalid input", details: parseResult.error.flatten() },
        { status: 400 }
      )
    }

    const { disk, size } = parseResult.data

    const conn = await getConnectionById(id)

    // The guest itself must be inside the tenant's pools before its storage
    // and quota are judged.
    const scopeDenied = await guardSessionGuest({ connectionId: id, conn, type, node, vmid })
    if (scopeDenied) return scopeDenied

    const tenantId = await getCurrentTenantId()
    try {
      const vdcInfo = await resolveVdcForTenant(tenantId, id, node)

      if (vdcInfo) {
        // Storage-tier scope (spec §6): a disk living on a storage that has
        // since dropped out of the tenant's vDC scope is refused outright,
        // independent of the requested delta.
        const infra = await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })
        let diskStorage: string | null = null
        // The disk the guest runs with, the one PVE grows: its storage for the
        // tier scope, its size to turn an absolute target ("64G") into the
        // growth it asks for.
        const resourceTypePve = type === 'lxc' ? 'lxc' : 'qemu'
        const cfg = await pveFetch<any>(conn, `/nodes/${encodeURIComponent(node)}/${resourceTypePve}/${encodeURIComponent(vmid)}/config?current=1`)
        const parsed = parseDriveString(String(cfg?.[disk] ?? ''))
        const currentSize = parsed.ok === false ? null : (parsed.drive.opts.find(([k]) => k === 'size')?.[1] ?? null)
        if (infra.kind === 'iaas') {
          const scope = infra.vdcScope
          diskStorage = parsed.ok === false ? null : parsed.drive.storage
          // Growing a disk writes to its storage: judged on the writable set,
          // so a disk somehow sitting on a read-only ISO library (#894) is refused.
          const allowed = scope ? writableStoragesFor(scope, id) : new Set<string>()
          if (diskStorage && !allowed.has(diskStorage)) {
            return NextResponse.json(
              { error: `Storage "${diskStorage}" is not authorised for this tenant.` }, { status: 403 })
          }
        }

        const deltaMb = resizeDeltaMb(size, currentSize)

        if (deltaMb > 0) {
          const quotaCheck = await checkAndReserveVdcQuota(id, vdcInfo.poolName, vdcInfo.quota, {
            type: 'resize',
            addStorageMb: deltaMb,
            addVms: 0,
            addStorageMbByStorage: diskStorage ? { [diskStorage]: deltaMb } : undefined,
          }, vdcInfo.storagePolicies, node, vmid)
          releaseQuota = quotaCheck.release

          if (!quotaCheck.allowed) {
            return NextResponse.json({
              error: 'Quota exceeded',
              violations: quotaCheck.violations,
            }, { status: 409 })
          }
        }
      }
    } catch (e: any) {
      const unverifiable = quotaUnverifiableResponse(e)
      if (unverifiable) return unverifiable
      if (e?.message === 'NODE_NOT_AUTHORIZED') {
        return NextResponse.json({ error: 'This node is not authorized for your vDC' }, { status: 403 })
      }
      throw e
    }

    // Déterminer le type de ressource pour l'API Proxmox
    const resourceType = type === 'lxc' ? 'lxc' : 'qemu'
    
    // Construire les paramètres
    const resizeParams: Record<string, any> = {
      disk,
      size,
    }
    
    // Appeler l'API Proxmox
    const endpoint = resourceType === 'qemu' 
      ? `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/resize`
      : `/nodes/${encodeURIComponent(node)}/lxc/${encodeURIComponent(vmid)}/resize`
    
    const result = await pveFetch<string>(
      conn,
      endpoint,
      {
        method: 'PUT',
        body: new URLSearchParams(
          Object.entries(resizeParams).map(([k, v]) => [k, String(v)])
        ).toString(),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    )

    // The guest's disk total grew: re-read it on the next inventory fetch
    // (#938), and once more when the task that grows it has ended.
    invalidateGuestDiskTotal(id, type, vmid)
    if (result) {
      const release = releaseQuota
      releaseQuota = () => void releaseWhenTaskStops(conn, String(result), node, () => {
        invalidateGuestDiskTotal(id, type, vmid)
        release()
      }).catch(() => undefined)
    }

    // Audit
    const { audit } = await import("@/lib/audit")

    await audit({
      action: "update",
      category: type === 'lxc' ? 'containers' : 'vms',
      resourceType: type,
      resourceId: vmid,
      details: { node, connectionId: id, disk, size },
    })

    return NextResponse.json({
      success: true,
      data: result,
      message: `Disk ${disk} resized by ${size}`
    })
  } catch (e: any) {
    const excluded = licenseExcludedResponse(e)
    if (excluded) return excluded
    console.error('Error resizing disk:', e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  } finally {
    releaseQuota()
  }
}

export const POST = withAudit({ category: "vms", resourceType: "guest", resourceTypeParam: "type", resourceParam: "vmid" }, withPublicApiGuard("vm-disk-resize", handler))
