import { NextResponse, after } from "next/server"
import { licenseExcludedResponse } from "@/lib/api/response"

import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { cloneVmSchema } from "@/lib/schemas"
import { getCurrentTenantId } from "@/lib/tenant"
import { guardSessionGuest } from "@/lib/vdc/guestGuard"
import { cloneGuestCore } from "@/lib/guests/cloneCore"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

// POST /api/v1/connections/{id}/guests/{type}/{node}/{vmid}/clone
// Clone a VM or template
async function handler(
  req: Request,
  ctx: { params: Promise<{ id: string; type: string; node: string; vmid: string }> | { id: string; type: string; node: string; vmid: string } }
) {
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

    // The clone itself (VMID range, storage scope, vDC quota and pool, GPUs,
    // network, IPAM, QoS, HA) is shared with the VDI reconciler.
    const tenantId = await getCurrentTenantId()

    const core = await cloneGuestCore({ conn, connectionId: id, type: type as "qemu" | "lxc", node, vmid, body, tenantId, defer: after })
    if (core.ok === false) return core.response
    const result = core.result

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
  }
}

export const POST = withAudit({ category: "vms", resourceType: "guest", resourceTypeParam: "type", resourceParam: "vmid", action: "clone" }, withPublicApiGuard("vm-clone", handler))
