import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { licenseExcludedResponse } from "@/lib/api/response"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { putSingleUse, takeSingleUse } from "@/lib/console/session"
import { getCurrentTenantId } from "@/lib/tenant"
import { getTenantInfrastructureScope } from "@/lib/tenant/infraScope"
import { guardSessionGuest } from "@/lib/vdc/guestGuard"
import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { createConsoleGrant } from "@/lib/console/rightsCheck"
import { tlsSessionFields } from "@/lib/proxmox/tlsTrust"

export const runtime = "nodejs"

async function handlePost(
  req: Request,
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

  // The link to Proxmox names the host: only for those who run the cluster.
  const infra = await getCurrentTenantId()
    .then(tenantId => getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true }))
    .catch(() => null)
  const showsHost = infra?.kind === "provider" || infra?.kind === "msp"

  // The rights are read again while the console stays open (roadmap#298): a
  // caller with no server-side session to check them against gets no console.
  const grant = await createConsoleGrant(req, { kind: "guest", connectionId: id, node, type: type as "qemu" | "lxc", vmid })
  if (!grant) {
    await auditConsole("failure", { connectionName: conn.name }, "Session not valid")

    return NextResponse.json({ error: "Session not valid" }, { status: 401 })
  }

  // Proxmox: POST .../vncproxy (option websocket=1)
  let responseBaseUrl = conn.baseUrl
  let data: any
  try {
    data = await pveFetch<any>(
      conn,
      `/nodes/${encodeURIComponent(node)}/${encodeURIComponent(type)}/${encodeURIComponent(vmid)}/vncproxy`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "websocket=1",
      },
      { onResponse: url => { responseBaseUrl = url } }
    )
  } catch (e: any) {
    const message = e?.message || String(e)
    await auditConsole("failure", { connectionName: conn.name }, message)

    return licenseExcludedResponse(e) ?? NextResponse.json({ error: message }, { status: 500 })
  }

  // Only the UPID is kept: the ticket, port and certificate are session
  // secrets and must never reach the journal or the SIEM forwarder.
  await auditConsole("success", { connectionName: conn.name, upid: data?.upid ?? null })

  const expiresAt = Date.now() + 30_000
  const sessionId = putSingleUse({
    baseUrl: responseBaseUrl,
    apiToken: conn.apiToken,
    ...tlsSessionFields(conn),
    node,
    type,
    vmid,
    port: data.port,
    ticket: data.ticket,
    expiresAt,
    grant,
  })

  const baseUrl = new URL(responseBaseUrl)
  const novncUrl = `${baseUrl.origin}/?console=${type}&novnc=1&vmid=${vmid}&vmname=VM${vmid}&node=${node}&resize=off&cmd=`

  return NextResponse.json({
    data: {
      sessionId,
      wsUrl: `/ws/console/${sessionId}`,
      password: data.ticket,
      expiresAt,
      ...(showsHost ? { novncUrl } : {}),
      port: data.port,
      ticket: data.ticket,
    },
  })
}

// export pour le service WS — thin wrapper over the shared store so the
// /api/internal/console/consume route and its tests are unchanged.
export function consumeConsoleSession(sessionId: string) {
  return takeSingleUse(sessionId)
}

export const POST = withAudit({ category: "vms", resourceType: "guest", resourceTypeParam: "type", resourceParam: "vmid", action: "console.open" }, handlePost)
