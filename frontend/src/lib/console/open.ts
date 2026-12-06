/**
 * Open a noVNC or SPICE session on a guest: one PVE ticket call, then the
 * secrets go into the short-lived console store and the browser only gets an
 * opaque sessionId (ws-proxy trades it over /api/internal/{console,spice}/consume).
 *
 * Shared by the console routes and the VDI connect route (roadmap#285): a VDI
 * stream carries `vdiSessionId` so ws-proxy can report when it ends. Rights,
 * scope and audit stay with the caller; a PVE error is thrown as is.
 */
import { pveFetch, type ProxmoxClientOptions } from "@/lib/proxmox/client"

import { putMultiUse, putSingleUse } from "./session"
import { parseSpiceConfig } from "./spiceConfig"

type ConsoleConn = ProxmoxClientOptions

export interface VncSession {
  sessionId: string
  wsUrl: string
  password: string
  expiresAt: number
  upid: string | null
  port: number
  ticket: string
  /** Base URL of the PVE node that answered (a cluster can answer from another node). */
  baseUrl: string
}

export async function openVncSession(
  conn: ConsoleConn,
  target: { node: string; type: string; vmid: string; vdiSessionId?: string },
): Promise<VncSession> {
  const { node, type, vmid } = target
  let responseBaseUrl = conn.baseUrl
  const data = await pveFetch<any>(
    conn,
    `/nodes/${encodeURIComponent(node)}/${encodeURIComponent(type)}/${encodeURIComponent(vmid)}/vncproxy`,
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "websocket=1" },
    { onResponse: (url: string) => { responseBaseUrl = url } },
  )

  const expiresAt = Date.now() + 30_000
  const sessionId = putSingleUse({
    baseUrl: responseBaseUrl,
    apiToken: conn.apiToken,
    insecure: conn.insecureDev,
    node,
    type,
    vmid,
    port: data.port,
    ticket: data.ticket,
    expiresAt,
    ...(target.vdiSessionId ? { vdiSessionId: target.vdiSessionId } : {}),
  })

  return {
    sessionId,
    wsUrl: `/ws/console/${sessionId}`,
    password: data.ticket,
    expiresAt,
    upid: data?.upid ?? null,
    port: data.port,
    ticket: data.ticket,
    baseUrl: responseBaseUrl,
  }
}

export interface SpiceSession {
  sessionId: string
  wsUrl: string
  password: string
}

export async function openSpiceSession(
  conn: ConsoleConn,
  target: { node: string; vmid: string; vdiSessionId?: string },
): Promise<SpiceSession> {
  const { node, vmid } = target
  // POST .../spiceproxy -> remote-viewer config. The `proxy` param is omitted
  // so Proxmox fills it with the node address it serves 3128 on. The browser
  // does the SPICE ticket auth client-side, so the password is returned; the
  // proxyticket/ca/host-subject stay server-side.
  const cfg = await pveFetch<any>(
    conn,
    `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/spiceproxy`,
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "" },
  )
  const parsed = parseSpiceConfig(cfg, conn.baseUrl)

  const sessionId = putMultiUse({
    proxyticket: parsed.proxyticket,
    proxyHost: parsed.proxyHost,
    proxyPort: parsed.proxyPort,
    tlsPort: parsed.tlsPort,
    ca: parsed.ca,
    hostSubject: parsed.hostSubject,
    insecure: conn.insecureDev,
    node,
    vmid,
    ...(target.vdiSessionId ? { vdiSessionId: target.vdiSessionId } : {}),
  })

  return { sessionId, wsUrl: `/ws/spice/${sessionId}`, password: parsed.password }
}
