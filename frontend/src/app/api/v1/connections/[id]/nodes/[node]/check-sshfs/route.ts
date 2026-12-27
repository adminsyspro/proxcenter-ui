import { NextResponse } from "next/server"
import { getConnectionById } from "@/lib/connections/getConnection"
import { resolveNodeSshEndpoint } from "@/lib/ssh/node-endpoint"
import { executeSSH } from "@/lib/ssh/exec"
import { SSHFS_CHECK_COMMAND } from "@/lib/ssh/nodeCommands"
import { buildNodeResourceId, checkPermission, PERMISSIONS } from "@/lib/rbac"
import { denyIaasTenant } from "@/lib/tenant/iaasGuard"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ id: string; node: string }> }

/**
 * GET — Check if sshfs is installed on a Proxmox node via SSH.
 * Uses "which sshfs" (whitelisted in orchestrator).
 * Returns { installed: boolean }
 */
export async function GET(_req: Request, ctx: Ctx) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied

  const { id, node } = await ctx.params

  const denied = await checkPermission(PERMISSIONS.VM_MIGRATE, "node", buildNodeResourceId(id, node))
  if (denied) return denied

  const conn = await getConnectionById(id)
  if (!conn) {
    return NextResponse.json({ error: "Connection not found" }, { status: 404 })
  }

  try {
    const nodeIp = await resolveNodeSshEndpoint(conn, node)
    // Only reads: still answers on a cluster outside the license (roadmap#58).
    const result = await executeSSH(id, nodeIp, SSHFS_CHECK_COMMAND, undefined, { op: "node.tool-check", readOnly: true })
    console.log("[check-sshfs]", node, "result:", JSON.stringify({ success: result.success, output: result.output?.trim(), error: result.error }))
    // "which sshfs" returns the path (e.g. /usr/bin/sshfs) on success, empty/error on failure
    const installed = result.success && !!result.output?.trim() && result.output.includes("sshfs")
    return NextResponse.json({ data: { installed } })
  } catch (e: any) {
    console.error("[check-sshfs] Error:", e?.message || e)
    return NextResponse.json({ data: { installed: false } })
  }
}
