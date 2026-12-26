import { NextResponse } from "next/server"
import { licenseExcludedResponse } from "@/lib/api/response"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { invalidateInventoryCache } from "@/lib/cache/inventoryCache"
import { guardSessionGuest } from "@/lib/vdc/guestGuard"
import { runRefusal } from "@/lib/vdc/nicHold"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

type RouteContext = {
  params: Promise<{ id: string; type: string; node: string; vmid: string; action: string }>
}

// Map action names to RBAC permissions
const ACTION_PERMISSIONS: Record<string, string> = {
  start: PERMISSIONS.VM_START,
  stop: PERMISSIONS.VM_STOP,
  shutdown: PERMISSIONS.VM_STOP,
  reboot: PERMISSIONS.VM_RESTART,
  reset: PERMISSIONS.VM_RESTART,
  suspend: PERMISSIONS.VM_SUSPEND,
  resume: PERMISSIONS.VM_SUSPEND,
}

// Valid actions that can be performed on VMs
const VALID_ACTIONS = ['start', 'stop', 'shutdown', 'reboot', 'reset', 'suspend', 'resume']

/** Actions that put the guest on its networks. */
const RUNS_GUEST = new Set(['start', 'resume', 'reboot', 'reset'])

/**
 * POST /api/v1/connections/[id]/guests/[type]/[node]/[vmid]/[action]
 *
 * Execute an action on a VM (start, stop, shutdown, reboot, suspend, resume)
 */
async function handler(_req: Request, ctx: RouteContext) {
  try {
    const { id, type, node, vmid, action } = await ctx.params

    if (!id || !type || !node || !vmid || !action) {
      return NextResponse.json({ error: "Missing parameters" }, { status: 400 })
    }

    // Validate action
    if (!VALID_ACTIONS.includes(action)) {
      return NextResponse.json({
        error: `Invalid action: ${action}. Valid actions are: ${VALID_ACTIONS.join(', ')}`
      }, { status: 400 })
    }

    // RBAC: Check permission for this action
    const permission = ACTION_PERMISSIONS[action]

    if (permission) {
      const resourceId = buildVmResourceId(id, node, type, vmid)
      const denied = await checkPermission(permission, "vm", resourceId)

      if (denied) return denied
    }

    // Get connection
    const conn = await getConnectionById(id)

    if (!conn) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    }

    // vDC confinement and strict path segments (a session has no token guard).
    const scopeDenied = await guardSessionGuest({ connectionId: id, conn, type, node, vmid })
    if (scopeDenied) return scopeDenied

    const heldBack = RUNS_GUEST.has(action) ? await runRefusal({ conn, connectionId: id, type, node, vmid }) : null
    if (heldBack) return NextResponse.json({ error: heldBack }, { status: 409 })

    // Execute action via Proxmox API
    const endpoint = `/nodes/${encodeURIComponent(node)}/${encodeURIComponent(type)}/${encodeURIComponent(vmid)}/status/${action}`

    const result = await pveFetch<any>(conn, endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    })

    // Invalider le cache inventaire pour que le prochain appel reflète le changement
    invalidateInventoryCache()

    // Audit
    const { audit } = await import("@/lib/audit")

    await audit({
      action: action as any,
      category: type === 'lxc' ? 'containers' : 'vms',
      resourceType: type,
      resourceId: vmid,
      details: { node, connectionId: id },
    })

    return NextResponse.json({
      data: result,
      node,
      connId: id,
      message: `Action '${action}' executed on ${type}/${vmid}`
    })
  } catch (e: any) {
    const excluded = licenseExcludedResponse(e)
    if (excluded) return excluded
    console.error(`[guest/action] Error:`, e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const POST = withAudit({ category: "vms", resourceType: "guest", resourceTypeParam: "type", resourceParam: "vmid", action: "execute" }, withPublicApiGuard("vm-power", handler))
