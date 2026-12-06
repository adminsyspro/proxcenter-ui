import { NextResponse } from "next/server"

import { licenseExcludedResponse } from "@/lib/api/response"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { takeSingleUse } from "@/lib/console/session"
import { openVncSession } from "@/lib/console/open"
import { guardSessionGuest } from "@/lib/vdc/guestGuard"
import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

async function handlePost(
  _req: Request,
  ctx: { params: Promise<{ id: string; type: string; node: string; vmid: string }> }
) {
  const { id, type, node, vmid } = await ctx.params

  // RBAC: Check vm.console permission
  const resourceId = buildVmResourceId(id, node, type, vmid)
  const denied = await checkPermission(PERMISSIONS.VM_CONSOLE, "vm", resourceId)
  if (denied) return denied

  // Proxmox records the vncproxy task under the technical API identity
  // ProxCenter connects with, so the PVE task log cannot tell which operator
  // opened the console. Every attempt is journaled here under the
  // authenticated ProxCenter user; the UPID ties the row to the PVE task so
  // the Events view can show both identities side by side.
  const auditConsole = (status: "success" | "failure", details: Record<string, unknown>, errorMessage?: string) =>
    audit({
      action: "console.open",
      category: type === "lxc" ? "containers" : "vms",
      resourceType: type,
      resourceId: vmid,
      details: { connectionId: id, node, ...details },
      status,
      errorMessage,
    }).catch(() => {})

  const conn = await getConnectionById(id)
  if (!conn) {
    await auditConsole("failure", {}, "Connection not found")

    return NextResponse.json({ error: "Connection not found" }, { status: 404 })
  }

  // A vDC session must not open a console on a guest outside its pools.
  const scopeDenied = await guardSessionGuest({ connectionId: id, conn, type, node, vmid })
  if (scopeDenied) {
    await auditConsole("failure", { connectionName: conn.name }, "Guest outside your vDC scope")

    return scopeDenied
  }

  // Proxmox: POST .../vncproxy (option websocket=1), then the ticket goes
  // into the console store (lib/console/open).
  let session: Awaited<ReturnType<typeof openVncSession>>
  try {
    session = await openVncSession(conn, { node, type, vmid })
  } catch (e: any) {
    const message = e?.message || String(e)
    await auditConsole("failure", { connectionName: conn.name }, message)

    return licenseExcludedResponse(e) ?? NextResponse.json({ error: message }, { status: 500 })
  }

  // Only the UPID is kept: the ticket, port and certificate are session
  // secrets and must never reach the journal or the SIEM forwarder.
  await auditConsole("success", { connectionName: conn.name, upid: session.upid })

  const baseUrl = new URL(session.baseUrl)
  const novncUrl = `${baseUrl.origin}/?console=${type}&novnc=1&vmid=${vmid}&vmname=VM${vmid}&node=${node}&resize=off&cmd=`

  return NextResponse.json({
    data: {
      sessionId: session.sessionId,
      wsUrl: session.wsUrl,
      password: session.password,
      expiresAt: session.expiresAt,
      novncUrl,
      port: session.port,
      ticket: session.ticket,
    },
  })
}

// export pour le service WS — thin wrapper over the shared store so the
// /api/internal/console/consume route and its tests are unchanged.
export function consumeConsoleSession(sessionId: string) {
  return takeSingleUse(sessionId)
}

export const POST = withAudit({ category: "vms", resourceType: "guest", resourceTypeParam: "type", resourceParam: "vmid", action: "console.open" }, handlePost)
