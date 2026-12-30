import { NextResponse } from "next/server"
import { upgradeStartCommand, upgradeStatusCommand } from "@/lib/ssh/nodeCommands"
import { licenseExcludedResponse } from "@/lib/api/response"
import { getConnectionById } from "@/lib/connections/getConnection"
import { resolveNodeSshEndpoint } from "@/lib/ssh/node-endpoint"
import { executeSSH, type SSHResult } from "@/lib/ssh/exec"
import { checkPermission, PERMISSIONS, buildNodeResourceId } from "@/lib/rbac"
import { verifyNodeTarget, sshTargetError } from "@/lib/ssh/verify-node-target"
import { withAudit } from "@/lib/audit/withAudit"
import { denyIaasTenant } from "@/lib/tenant/iaasGuard"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ id: string; node: string }> }

/**
 * POST — Start a node upgrade via SSH (apt-get dist-upgrade).
 * The command runs in background (nohup) so the HTTP request returns immediately.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied

  const { id, node } = await ctx.params

  const denied = await checkPermission(
    PERMISSIONS.NODE_MANAGE,
    "node",
    buildNodeResourceId(id, node)
  )
  if (denied) return denied

  const conn = await getConnectionById(id)
  if (!conn) {
    return NextResponse.json({ error: "Connection not found" }, { status: 404 })
  }

  let autoReboot = false
  try {
    const body = await req.json()
    autoReboot = !!body.auto_reboot
  } catch {
    // no body is fine
  }

  const nodeIp = await resolveNodeSshEndpoint(conn, node)

  const check = await verifyNodeTarget(id, conn, node, nodeIp)
  if (!check.ok) {
    return NextResponse.json({ error: check.error }, { status: check.status })
  }

  // What the run does and why: upgradeStartCommand (lib/ssh/nodeCommands).
  const script = upgradeStartCommand(autoReboot)

  let result: SSHResult
  try {
    result = await executeSSH(id, nodeIp, script, undefined, { op: "node.upgrade" })
  } catch (e) {
    // The cluster is outside the license: executeSSH refused the upgrade
    // itself (roadmap#58), with the code the UI recognises.
    const excluded = licenseExcludedResponse(e)
    if (excluded) return excluded
    throw e
  }

  if (!result.success) {
    return NextResponse.json(
      { error: sshTargetError(node, nodeIp, result.error || "Failed to start upgrade") },
      { status: 500 }
    )
  }

  return NextResponse.json({ started: true })
}

/**
 * GET — Poll the upgrade status + logs from the node.
 */
export async function GET(_req: Request, ctx: Ctx) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied

  const { id, node } = await ctx.params

  const denied = await checkPermission(
    PERMISSIONS.NODE_VIEW,
    "node",
    buildNodeResourceId(id, node)
  )
  if (denied) return denied

  const conn = await getConnectionById(id)
  if (!conn) {
    return NextResponse.json({ error: "Connection not found" }, { status: 404 })
  }

  const nodeIp = await resolveNodeSshEndpoint(conn, node)

  const command = upgradeStatusCommand()

  // Only reads, so the poll still answers on a cluster outside the license.
  const result = await executeSSH(id, nodeIp, command, undefined, { op: "node.upgrade-status", readOnly: true, asAccount: true })

  if (!result.success) {
    return NextResponse.json(
      { error: sshTargetError(node, nodeIp, result.error || "Failed to poll upgrade status") },
      { status: 500 }
    )
  }

  const parts = (result.output || "").split("---SEPARATOR---")
  const status = (parts[0] || "UNKNOWN").trim()
  const logs = (parts[1] || "").trim()
  const rebootRequired = (parts[2] || "NO").trim() === "YES"

  return NextResponse.json({
    status,
    logs,
    reboot_required: rebootRequired,
  })
}

export const POST = withAudit({ category: "nodes", resourceType: "node", resourceParam: "node", action: "upgrade" }, handlePost)
