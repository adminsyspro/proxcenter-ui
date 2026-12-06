import { NextResponse } from "next/server"

import { getConnectionById } from "@/lib/connections/getConnection"
import { captureGuestScreenshot, screenshotResponse } from "@/lib/console/screenshot"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { assertVmid } from "@/lib/ssh/validate"
import { guardSessionGuest } from "@/lib/vdc/guestGuard"

export { pruneScreenshotCaches } from "@/lib/console/screenshot"

export const runtime = "nodejs"

/** Whether the caller holds vm.console on `node`, the node a frame was or will be captured on. */
async function consoleCovers(id: string, node: string, type: string, vmid: string): Promise<boolean> {
  return !(await checkPermission(PERMISSIONS.VM_CONSOLE, "vm", buildVmResourceId(id, node, type, vmid)))
}

/**
 * GET /api/v1/connections/[id]/guests/[type]/[node]/[vmid]/screenshot
 * Captures a screenshot of a running QEMU VM via SSH (lib/console/screenshot)
 * and returns a binary `image/jpeg` body. Non-capture outcomes (lxc,
 * no_display, ssh_failed, ...) are returned as JSON. Only works for QEMU VMs
 * with SSH enabled on the connection.
 */
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string; type: string; node: string; vmid: string }> }
) {
  const { id, type, node, vmid } = await ctx.params

  // Only QEMU VMs have a framebuffer
  if (type !== 'qemu') {
    return NextResponse.json({ data: null, reason: 'lxc' })
  }

  // Constrain the VMID to a positive integer before it reaches the
  // `qm monitor ... ${vmid}` / `${tmpFile}` shell command run on the node.
  let safeVmid: string
  try {
    safeVmid = assertVmid(vmid)
  } catch {
    return NextResponse.json({ data: null, reason: 'invalid_vmid' }, { status: 400 })
  }

  // RBAC: Check vm.console permission
  const resourceId = buildVmResourceId(id, node, type, vmid)
  const denied = await checkPermission(PERMISSIONS.VM_CONSOLE, "vm", resourceId)

  if (denied) return denied

  const conn = await getConnectionById(id)

  if (!conn) {
    return NextResponse.json({ error: "Connection not found" }, { status: 404 })
  }

  // Before the cache lookup: a frame another operator captured seconds ago
  // must not be served to a vDC session whose guest this is not. The guest
  // may sit on another vDC node than the URL says (moved-node retry below).
  const scopeDenied = await guardSessionGuest({ connectionId: id, conn, type, node, vmid, allowMovedNode: true })
  if (scopeDenied) return scopeDenied

  const result = await captureGuestScreenshot({
    conn,
    connectionId: id,
    node,
    vmid: safeVmid,
    mayUseNode: n => consoleCovers(id, n, type, vmid),
  })
  return screenshotResponse(result)
}
