import { NextResponse } from "next/server"
import { haMaintenanceCommand } from "@/lib/ssh/nodeCommands"
import { licenseExcludedResponse } from "@/lib/api/response"
import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById, isConnectionNotFoundError } from "@/lib/connections/getConnection"
import { checkPermission, buildNodeResourceId, PERMISSIONS } from "@/lib/rbac"
import { executeSSH } from "@/lib/ssh/exec"
import { assertNodeName } from "@/lib/ssh/validate"
import { safeLog } from "@/lib/log/sanitize"
import { formatSshEndpoint, resolveNodeSshEndpoint } from "@/lib/ssh/node-endpoint"
import { withAudit } from "@/lib/audit/withAudit"
import { denyIaasTenant } from "@/lib/tenant/iaasGuard"

export const runtime = "nodejs"

// Map a thrown error to the right HTTP response: a cluster outside the license
// (executeSSH refused the command itself, roadmap#58) answers 403 with its
// code, a genuine not-found becomes a 404, everything else (DB/crypto/infra)
// surfaces as a 500 with the original message. Shared by all three handlers so
// the distinction lives in one place.
function maintenanceError(label: string, e: any, fallback: string): NextResponse {
  const excluded = licenseExcludedResponse(e)
  if (excluded) return excluded
  console.error(`[maintenance] ${label} Error:`, e?.message)
  if (isConnectionNotFoundError(e)) {
    return NextResponse.json({ error: "Connection not found" }, { status: 404 })
  }
  return NextResponse.json({ error: e?.message || fallback }, { status: 500 })
}

// Enter (enable) or exit (disable) HA maintenance on a node via SSH. POST and
// DELETE are identical bar the verb, so the whole body lives here.
async function toggleMaintenance(
  ctx: { params: Promise<{ id: string; node: string }> },
  enable: boolean
): Promise<NextResponse> {
  const label = enable ? 'POST' : 'DELETE'
  const fallback = enable ? 'Failed to enter maintenance mode' : 'Failed to exit maintenance mode'
  try {
    const { id, node } = await ctx.params

    // Constrain the node name to the PVE hostname grammar before it is
    // interpolated into the `ha-manager crm-command ... ${node}` shell command
    // executed on the node (command injection).
    let safeNode: string
    try {
      safeNode = assertNodeName(node)
    } catch {
      return NextResponse.json({ error: "Invalid node name" }, { status: 400 })
    }

    const resourceId = buildNodeResourceId(id, safeNode)
    const denied = await checkPermission(PERMISSIONS.NODE_MANAGE, "node", resourceId)
    if (denied) return denied

    const conn = await getConnectionById(id)

    const nodeIp = await resolveNodeSshEndpoint(conn, safeNode)
    const command = `ha-manager crm-command node-maintenance ${enable ? 'enable' : 'disable'} ${safeNode}`

    console.log(`[maintenance] ${label} ${safeLog(safeNode)}: executing via SSH on ${safeLog(formatSshEndpoint(nodeIp))}: ${safeLog(command)}`)
    const result = await executeSSH(id, nodeIp, haMaintenanceCommand(enable, safeNode), undefined, { op: "node.ha-maintenance" })

    if (result.success) {
      return NextResponse.json({ success: true, method: 'ssh', output: result.output })
    }
    return NextResponse.json({
      error: result.error,
      hint: `Run manually on a PVE node: ${command}`
    }, { status: 500 })
  } catch (e: any) {
    return maintenanceError(label, e, fallback)
  }
}

/**
 * GET /api/v1/connections/[id]/nodes/[node]/maintenance
 *
 * Returns current maintenance status via hastate from cluster resources.
 */
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string; node: string }> }
) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied

  try {
    const { id, node } = await ctx.params

    const resourceId = buildNodeResourceId(id, node)
    const denied = await checkPermission(PERMISSIONS.NODE_VIEW, "node", resourceId)
    if (denied) return denied

    const conn = await getConnectionById(id)

    const nodeResources = await pveFetch<any[]>(conn, '/cluster/resources?type=node')
    const nodeResource = (nodeResources || []).find((nr: any) => nr?.node === node)
    const maintenance = nodeResource?.hastate === 'maintenance' ? 'maintenance' : null

    return NextResponse.json({ data: { maintenance } })
  } catch (e: any) {
    return maintenanceError('GET', e, 'Failed to get maintenance status')
  }
}

/**
 * POST /api/v1/connections/[id]/nodes/[node]/maintenance
 *
 * Enter maintenance mode via SSH: ha-manager crm-command node-maintenance enable <node>
 */
async function handlePost(
  _req: Request,
  ctx: { params: Promise<{ id: string; node: string }> }
) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied

  return toggleMaintenance(ctx, true)
}

/**
 * DELETE /api/v1/connections/[id]/nodes/[node]/maintenance
 *
 * Exit maintenance mode via SSH: ha-manager crm-command node-maintenance disable <node>
 */
async function handleDelete(
  _req: Request,
  ctx: { params: Promise<{ id: string; node: string }> }
) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied

  return toggleMaintenance(ctx, false)
}

export const POST = withAudit({ category: "nodes", resourceType: "node", resourceParam: "node", action: "maintenance" }, handlePost)
export const DELETE = withAudit({ category: "nodes", resourceType: "node", resourceParam: "node", action: "maintenance" }, handleDelete)
