#!/usr/bin/env node
/**
 * WebSocket Proxy pour noVNC/xterm.js -> Proxmox VNC/Terminal
 *
 * Can be used in two modes:
 *   1. Imported as module: handleWsConnection of ./ws-proxy.mts
 *   2. Standalone: node ws-proxy.mts (for debugging)
 *
 * Routes:
 *   /ws/console/{sessionId} - Console VM/CT via session stockée
 *   /ws/shell/{sessionId}   - Shell node via session stockée
 *   /ws/k8s-exec/{sessionId} - Terminal in a Kubernetes pod's container (ws-k8s-exec.mts)
 */

import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'

import { WebSocket, WebSocketServer, type RawData } from 'ws'

import { ACCESS_REVOKED_CODE, createRightsWatcher, errorText, httpCheck, revokedReason, type ConsoleGrant } from './ws-console-rights.mts'
import { handleK8sExec, type ExecConnection } from './ws-k8s-exec.mts'

declare global {
  var __pxcInternalSecret: string | undefined
}

// Load .env files before reading APP_SECRET / PORT / etc. ws-proxy
// runs under `node`, which (unlike `next dev`) does not auto-load .env,
// so process.env.APP_SECRET would be empty in local dev without this.
// @next/env is bundled with Next and silently no-ops in containers where
// no .env file is present (the secret is provided via the container env).
try {
  const nextEnv = createRequire(import.meta.url)('@next/env') as typeof import('@next/env')
  nextEnv.loadEnvConfig(import.meta.dirname)
} catch {
  // @next/env unavailable (standalone runtime build) — fall back to
  // whatever the container injected via env.
}

/**
 * TLS options toward a PVE node for a console or shell session, the same rules
 * as src/lib/proxmox/tlsTrust.ts (tlsOptionsFor), rebuilt from the plain
 * `insecure` / `tls` fields the session carries (roadmap#226):
 *   insecure !== false          no verification (also a session that predates the field)
 *   no tls anchor               the system authorities and the host name
 *   tls.kind === 'cluster_ca'   the cluster authority only, name checked unless checkName is false
 *   tls.kind === 'certificate'  this exact certificate, by SHA-256
 */
function normalizeFingerprint(fp: string | undefined): string {
  const hex = String(fp || '').replace(/[^0-9a-f]/gi, '').toUpperCase()
  return (hex.match(/.{2}/g) || []).join(':')
}
export function tlsOptionsForSession(session: Pick<SessionBase, 'insecure' | 'tls'>): tls.ConnectionOptions {
  if (session.insecure !== false) return { rejectUnauthorized: false }
  const t = session.tls
  if (!t || !t.pem) return { rejectUnauthorized: true }
  if (t.kind === 'cluster_ca') {
    return t.checkName === false
      ? { rejectUnauthorized: true, ca: t.pem, checkServerIdentity: () => undefined }
      : { rejectUnauthorized: true, ca: t.pem }
  }
  const expected = normalizeFingerprint(t.fingerprint)
  return {
    rejectUnauthorized: true,
    ca: t.pem,
    allowPartialTrustChain: true,
    checkServerIdentity: (_host, cert) => {
      const got = normalizeFingerprint(cert && cert.fingerprint256)
      return got === expected ? undefined : new Error(`The server certificate changed (expected SHA-256 ${expected}, got ${got})`)
    },
  }
}

// Always use localhost for internal API calls (ws-proxy runs in same container as frontend)
const APP_PORT = process.env.PORT || 3000
const INTERNAL_API_URL = `http://localhost:${APP_PORT}`

// Shared secret used to authenticate ws-proxy against the Next.js
// /api/internal/* routes: drawn by start.mts at each start (same process).
// APP_SECRET stands in only when ws-proxy runs on its own in development
// (lib/internal-auth.ts accepts it only outside production).
const INTERNAL_SECRET = globalThis.__pxcInternalSecret || process.env.APP_SECRET || ''

/** What the app's consume routes answer. `grant` goes back to the app as is. */
interface SessionBase {
  insecure?: boolean
  tls?: { kind?: string; pem?: string; checkName?: boolean; fingerprint?: string }
  grant?: ConsoleGrant
}

interface ShellSession extends SessionBase {
  host: string
  pvePort: number
  port: number
  ticket: string
  node: string
  user?: string
  apiToken?: string
}

interface SpiceSession extends SessionBase {
  proxyticket: string
  proxyHost: string
  proxyPort: number
  tlsPort: number
  ca?: string
  hostSubject?: string
}

interface ConsoleSession extends SessionBase {
  baseUrl: string
  port: number
  ticket: string
  node: string
  type: string
  vmid: number | string
  apiToken?: string
}

const INTERNAL_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  'X-Internal-Caller': 'proxcenter-ws-proxy',
  ...(INTERNAL_SECRET ? { 'X-Internal-Secret': INTERNAL_SECRET } : {}),
}

// The rights behind every open console are read again at a bounded interval
// and a console whose rights were withdrawn is closed (roadmap#298). One
// watcher for the process: one call per interval, whatever the number of
// consoles. See ws-console-rights.mts.
const rightsWatcher = createRightsWatcher({
  check: httpCheck(`${INTERNAL_API_URL}/api/internal/console-sessions/check`, INTERNAL_HEADERS),
})

/**
 * Largest frame a browser may send to the proxy (ws `maxPayload`; a bigger
 * frame closes the socket with 1009). Only the browser-to-proxy direction is
 * capped: the upstream sockets we open to Proxmox keep ws's default, since a
 * VNC framebuffer update can weigh several MiB. Client-to-server console
 * traffic is small: noVNC sends key, pointer and clipboard events, xterm.js
 * keystrokes and pastes, spice-html5 input events and agent messages of at
 * most VD_AGENT_MAX_DATA_SIZE (2 KiB) even for file transfers. Before this cap
 * an unauthenticated client could push a 60 MiB frame through the upgrade.
 */
export const WS_MAX_PAYLOAD_BYTES = 1024 * 1024

/**
 * Bytes a SPICE client may send before the upstream tunnel is ready. Those
 * frames are queued in memory while the session is resolved and the CONNECT +
 * TLS handshake completes; spice-html5 only sends its SpiceLinkMess (a few
 * dozen bytes) and then waits, so a client that keeps pushing is not a
 * console, and the queue is closed instead of growing with it.
 */
export const SPICE_PREAUTH_BUFFER_MAX_BYTES = 64 * 1024

// ── Where a console WebSocket comes from ──────────────────────────────────
// A browser names the page that opens a WebSocket in Origin, and sends the
// session cookie along whatever that page is: only ProxCenter's own pages may
// open a console socket. Same rule as the writes to /api (src/proxy.ts); this
// file runs outside the Next bundle, so the comparison below mirrors
// originIsOwn of src/lib/http/crossOrigin.ts by hand, and
// src/lib/console/wsOriginGuard.test.ts runs both against the same cases.

/** scheme://host[:port] of an http(s) URL, or null. */
function httpOrigin(value: string | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(String(value).trim())

    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

/** The origins that are ProxCenter's own whatever Host says: its public URL (NEXTAUTH_URL, APP_URL). */
/** The settings that name ProxCenter's own origins. */
type OriginEnv = { NEXTAUTH_URL?: string; APP_URL?: string }

function trustedOrigins(env: OriginEnv): Set<string> {
  const out = new Set<string>()

  for (const value of [env.NEXTAUTH_URL, env.APP_URL]) {
    const origin = httpOrigin(value)

    if (origin) out.add(origin)
  }

  return out
}

/** Whether an origin is the host of a Host header; a Host without a port matches on the name alone. */
function originMatchesHost(origin: URL, hostHeader: string, anyPort: boolean): boolean {
  const m = /^(\[[0-9a-f:.]+\]|[^\s:/[\]@]+)(?::(\d{1,5}))?$/i.exec(String(hostHeader).trim())

  if (!m || m[1].toLowerCase() !== origin.hostname.toLowerCase()) return false
  if (anyPort || m[2] === undefined) return true
  const defaultPort = origin.protocol === 'https:' ? '443' : '80'

  return Number(m[2]) === Number(origin.port || defaultPort)
}

/**
 * Whether a WebSocket handshake may go on: it names no Origin (not a
 * browser), or its Origin is ProxCenter's own (a trusted origin, the host the
 * request reached, the public host a reverse proxy names). Where the browser
 * says itself how the page relates to this server (Sec-Fetch-Site: Firefox
 * does on a WebSocket, Chromium does not), its word alone decides. A Host
 * without a port matches any port of that name here (unlike a write): a
 * console authenticates by its one-time session, never by the cookie.
 * `anyPort` compares the name alone and leaves Sec-Fetch-Site aside: the
 * standalone proxy listens on a port of its own, another origin by design.
 */
export function wsOriginAllowed(headers: http.IncomingHttpHeaders, env: OriginEnv = process.env, { anyPort = false } = {}): boolean {
  const raw = headers.origin

  if (raw === undefined || raw === '') return true
  const site = String(headers['sec-fetch-site'] || '').trim().toLowerCase()

  if (site && !anyPort) return site === 'same-origin' || site === 'none'
  const normalized = httpOrigin(raw)

  if (!normalized) return false
  if (trustedOrigins(env).has(normalized)) return true
  const origin = new URL(normalized)
  const hosts = [headers.host || '', ...String(headers['x-forwarded-host'] || '').split(',')]

  return hosts.some((h) => String(h).trim() !== '' && originMatchesHost(origin, h, anyPort))
}

/** Answers 403 and closes the socket of an upgrade asked by a page of another origin. True when it refused. */
export function refuseForeignWsOrigin(req: http.IncomingMessage, socket: Duplex, env: OriginEnv = process.env): boolean {
  if (wsOriginAllowed(req.headers, env)) return false
  // The route without its last segment (the session id), one bounded line whatever was sent.
  const route = `${String(req.url || '').split('?')[0].split('/').slice(0, -1).join('/').slice(0, 200)}/…`

  console.warn(`[WS] upgrade from another origin refused: ${JSON.stringify(route)} origin=${JSON.stringify(String(req.headers.origin).slice(0, 200))}`)
  socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  // A client that keeps its own half open does not hold the socket.
  if ('setTimeout' in socket) (socket as net.Socket).setTimeout(5000, () => socket.destroy())

  return true
}

// Session fields that are credentials (PVE API token, VNC/termproxy ticket,
// spiceproxy ticket) or bulky (CA bundle). Logged sessions go through
// redactSession so a malformed consume answer never prints them.
const SENSITIVE_SESSION_KEYS = new Set([
  'apitoken', 'ticket', 'proxyticket', 'password', 'secret', 'token', 'authorization', 'ca', 'sid',
])

/**
 * Copy of a session object safe for the log: credential fields replaced by
 * '***', other values kept so the shape of a bad answer stays diagnosable.
 * Non-object inputs are described, not printed.
 */
export function redactSession(session: unknown): unknown {
  if (session === null || typeof session !== 'object') return `<${session === null ? 'null' : typeof session}>`
  const out: Record<string, unknown> = Array.isArray(session) ? ([] as unknown as Record<string, unknown>) : {}
  for (const [key, value] of Object.entries(session)) {
    if (SENSITIVE_SESSION_KEYS.has(key.toLowerCase())) {
      out[key] = value === null || value === undefined ? value : '***'
    } else if (value !== null && typeof value === 'object') {
      out[key] = redactSession(value)
    } else {
      out[key] = value
    }
  }
  return out
}

/** Byte length of a ws 'message' payload, whatever binaryType produced. */
export function frameByteLength(data: RawData | string): number {
  if (Buffer.isBuffer(data)) return data.length
  if (data instanceof ArrayBuffer) return data.byteLength
  if (Array.isArray(data)) return data.reduce((n: number, chunk) => n + frameByteLength(chunk), 0)
  return Buffer.byteLength(String(data))
}

/**
 * Queue of frames bounded by their total byte size. push() returns false, and
 * drops everything, once a frame would take the queue past `maxBytes`; the
 * caller then closes the connection.
 */
export function createBoundedQueue(maxBytes: number) {
  const frames: Buffer[] = []
  let bytes = 0
  return {
    push(data: Buffer): boolean {
      bytes += frameByteLength(data)
      if (bytes > maxBytes) {
        frames.length = 0
        return false
      }
      frames.push(data)
      return true
    },
    drain(write: (frame: Buffer) => void) {
      for (const frame of frames) write(frame)
      frames.length = 0
      bytes = 0
    },
    get length() { return frames.length },
    get bytes() { return bytes },
  }
}

/**
 * Handle an incoming WebSocket connection.
 * Called by the unified server (start.mts) or standalone wss.
 */
export async function handleWsConnection(clientWs: WebSocket, req: Pick<http.IncomingMessage, 'url' | 'headers'>): Promise<void> {
  try {
    await routeWsConnection(clientWs, req)
  } catch (err) {
    // The handshake is already accepted: a connection nobody handles would
    // stay open.
    console.error('[WS] Connection handling failed:', errorText(err))
    clientWs.close(1011, 'Internal error')
  }
}

async function routeWsConnection(clientWs: WebSocket, req: Pick<http.IncomingMessage, 'url' | 'headers'>): Promise<void> {
  // ws emits 'error' on the client socket when a frame exceeds maxPayload (or
  // the peer misbehaves), and an EventEmitter with no 'error' listener turns
  // that into an uncaught exception. The route handlers below only attach
  // theirs after the session lookup has resolved, so this one covers the gap.
  clientWs.on('error', (err) => {
    console.error('[WS] Client socket error:', errorText(err))
  })

  // The browser may leave while its session is fetched below (a tab closed,
  // React's double mount in dev): the routes' own close listeners come after
  // that await and would miss it, leaving an upstream opened for nobody and a
  // console watched forever. Checked after each fetch.
  let clientGone = clientWs.readyState !== WebSocket.OPEN
  clientWs.once('close', () => { clientGone = true })

  // Only the path is read: the Host is the client's, and may not be one.
  const url = new URL(req.url || '/', 'http://localhost')

  // Normalize path: strip /api/internal prefix if present (for direct access without nginx)
  let pathname = url.pathname
  if (pathname.startsWith('/api/internal/')) {
    pathname = pathname.replace('/api/internal', '')
  }

  const pathParts = pathname.split('/')

  console.log(`[WS] New connection: ${url.pathname} -> ${pathname}`)

  // Route: /ws/shell/{sessionId}
  // The browser only ever sees a sessionId. We trade it for the actual
  // PVE termproxy parameters (including the apiToken) here, behind the
  // APP_SECRET-gated /api/internal/shell/consume endpoint.
  if (pathParts[1] === 'ws' && pathParts[2] === 'shell' && pathParts[3]) {
    const sessionId = pathParts[3]

    console.log(`[WS] Shell session: ${sessionId}`)

    let session: ShellSession
    try {
      const sessionRes = await fetch(`${INTERNAL_API_URL}/api/internal/shell/consume`, {
        method: 'POST',
        headers: INTERNAL_HEADERS,
        body: JSON.stringify({ sessionId })
      })
      if (!sessionRes.ok) {
        const err = await sessionRes.text()
        console.error(`[WS] Shell session not found or expired: ${sessionId}`, err)
        clientWs.close(4001, 'Session not found or expired')
        return
      }
      session = (await sessionRes.json()) as ShellSession
    } catch (err) {
      console.error('[WS] Shell consume error:', errorText(err))
      clientWs.close(4004, 'Internal error')
      return
    }

    const { host, pvePort, port, ticket, node, user, apiToken } = session
    if (!host || !port || !ticket || !node) {
      console.error('[WS] Invalid shell session data:', redactSession(session))
      clientWs.close(4002, 'Invalid session data')
      return
    }
    if (clientGone) {
      console.log(`[WS] Shell client left before its session resolved: ${sessionId}`)
      return
    }

    // The connection's own certificate trust (tlsOptionsForSession). A
    // session that predates the fields keeps the legacy permissive
    // behaviour so an in-flight rolling deploy does not lock anyone out.
    const tlsOptions = tlsOptionsForSession(session)
    const rejectUnauthorized = tlsOptions.rejectUnauthorized

    console.log(`[WS] Shell connection to ${host}:${pvePort} (VNC port: ${port}, user: ${user}, tls_verify: ${rejectUnauthorized})`)

    try {
      const basePath = `/api2/json/nodes/${encodeURIComponent(node)}`
      const pveWsUrl = `wss://${host}:${pvePort}${basePath}/vncwebsocket?port=${port}&vncticket=${encodeURIComponent(ticket)}`

      console.log(`[WS] Connecting to Proxmox: ${pveWsUrl.replace(/vncticket=[^&]+/, 'vncticket=***')}`)

      const wsHeaders: Record<string, string> = {
        'Origin': `https://${host}:${pvePort}`
      }
      if (apiToken) {
        wsHeaders['Authorization'] = `PVEAPIToken=${apiToken}`
      }

      const pveWs = new WebSocket(pveWsUrl, ['binary'], {
        ...tlsOptions,
        headers: wsHeaders
      })

      // Proxmox termproxy handshake: send "user:ticket\n", wait for "OK"
      let authenticated = false

      const unwatch = rightsWatcher.register(session.grant, (cause) => {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close(ACCESS_REVOKED_CODE, revokedReason(cause))
        if (pveWs.readyState === WebSocket.OPEN || pveWs.readyState === WebSocket.CONNECTING) pveWs.close()
      })

      pveWs.on('open', () => {
        console.log('[WS] Connected to Proxmox shell, sending auth handshake...')
        // Proxmox termproxy expects "user:ticket\n" as the first message
        // The ticket is bound to the full API token identity (user@realm!tokenname)
        const authUser = user || (apiToken ? apiToken.split('!')[0] : 'root@pam')
        pveWs.send(`${authUser}:${ticket}\n`)
      })

      pveWs.on('message', (data, isBinary) => {
        if (!authenticated) {
          // First message should be "OK" from Proxmox
          const text = Buffer.isBuffer(data) ? data.toString() :
                       data instanceof ArrayBuffer ? Buffer.from(data).toString() : String(data)
          if (text.startsWith('OK')) {
            authenticated = true
            console.log('[WS] Shell auth OK, session ready')
            return
          } else {
            console.error('[WS] Shell auth failed:', text)
            clientWs.close(4003, 'Proxmox auth failed')
            pveWs.close()
            return
          }
        }
        // After auth: relay data to client
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: isBinary })
        }
      })

      pveWs.on('close', (code, reason) => {
        console.log(`[WS] Proxmox shell closed: ${code} ${reason}`)
        if (clientWs.readyState === WebSocket.OPEN) {
          const safeCode = (code === 1000 || (code >= 3000 && code <= 4999)) ? code : 1000
          clientWs.close(safeCode, reason?.toString() || '')
        }
      })

      pveWs.on('error', (err) => {
        console.error('[WS] Proxmox shell error:', err.message)
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close(4003, 'Proxmox connection error')
        }
      })

      // Relay client messages to Proxmox (only after auth)
      clientWs.on('message', (data, isBinary) => {
        if (pveWs.readyState === WebSocket.OPEN && authenticated) {
          pveWs.send(data, { binary: isBinary })
        }
      })

      clientWs.on('close', () => {
        console.log('[WS] Shell client disconnected')
        unwatch()
        if (pveWs.readyState === WebSocket.OPEN || pveWs.readyState === WebSocket.CONNECTING) {
          pveWs.close()
        }
      })

      clientWs.on('error', (err) => {
        console.error('[WS] Shell client error:', err.message)
        if (pveWs.readyState === WebSocket.OPEN || pveWs.readyState === WebSocket.CONNECTING) {
          pveWs.close()
        }
      })

    } catch (err) {
      console.error('[WS] Shell error:', err)
      clientWs.close(4004, 'Internal error')
    }

    return
  }

  // Route: /ws/spice/{sessionId} - QEMU SPICE console (spice-html5).
  // spice-html5 opens one WS per channel; each WS maps to its own upstream:
  // TCP -> node:3128 -> HTTP CONNECT {proxyticket}:{tlsPort} -> TLS -> relay.
  if (pathParts[1] === 'ws' && pathParts[2] === 'spice' && pathParts[3]) {
    const sessionId = pathParts[3]
    console.log(`[WS] SPICE session: ${sessionId}`)

    // SPICE differs from VNC: the client (spice-html5) speaks FIRST, sending
    // its SpiceLinkMess the instant the WebSocket opens. Resolving the session
    // (the consume fetch below) is async, so if the 'message' listener were
    // attached only afterwards, that first frame would arrive during the await
    // with no listener and be dropped by ws — leaving the SPICE link half-open
    // and the console hanging forever. So wire up the client listeners and the
    // pre-upstream buffer BEFORE any await. Frames that arrive before the
    // upstream TLS tunnel is ready are queued and flushed once it connects.
    let upstream: tls.TLSSocket | null = null
    let upstreamReady = false
    let tcp: net.Socket | null = null
    const clientBuf = createBoundedQueue(SPICE_PREAUTH_BUFFER_MAX_BYTES)

    const closeAll = (code: number, reason: string) => {
      try { if (clientWs.readyState === WebSocket.OPEN) clientWs.close(code || 1000, reason || '') } catch {}
      try { upstream && upstream.destroy() } catch {}
      try { tcp && tcp.destroy() } catch {}
    }

    // A Buffer: the socket keeps ws's default binaryType.
    clientWs.on('message', (data: Buffer) => {
      if (upstreamReady && upstream && upstream.writable) {
        upstream.write(data)
      } else if (!clientBuf.push(data)) {
        // Nothing has been authenticated yet (the session may not even have
        // resolved): a client flooding the queue at this point is not a
        // SPICE link handshake. 1009 is ws's own "message too big".
        console.error(`[WS] SPICE client sent more than ${SPICE_PREAUTH_BUFFER_MAX_BYTES} bytes before the upstream was ready; closing ${sessionId}`)
        closeAll(1009, 'Pre-auth buffer exceeded')
      }
    })
    clientWs.on('close', () => closeAll(1000, ''))
    clientWs.on('error', () => closeAll(1011, 'client error'))

    let session: SpiceSession
    try {
      const r = await fetch(`${INTERNAL_API_URL}/api/internal/spice/consume`, {
        method: 'POST',
        headers: INTERNAL_HEADERS,
        body: JSON.stringify({ sessionId }),
      })
      if (!r.ok) {
        const err = await r.text()
        console.error(`[WS] SPICE session not found/expired: ${sessionId}`, err)
        clientWs.close(4001, 'Session not found or expired')
        return
      }
      session = (await r.json()) as SpiceSession
    } catch (err) {
      console.error('[WS] SPICE consume error:', errorText(err))
      clientWs.close(4004, 'Internal error')
      return
    }

    const { proxyticket, proxyHost, proxyPort, tlsPort, ca, hostSubject, insecure } = session
    if (!proxyticket || !proxyHost || !tlsPort) {
      console.error('[WS] Invalid SPICE session data:', redactSession(session))
      clientWs.close(4002, 'Invalid session data')
      return
    }

    if (clientGone) {
      console.log(`[WS] SPICE client left before its session resolved: ${sessionId}`)
      return
    }

    // Every channel of the console carries the same grant: one check, all closed together.
    const unwatchSpice = rightsWatcher.register(session.grant, (cause) => closeAll(ACCESS_REVOKED_CODE, revokedReason(cause)))
    clientWs.on('close', unwatchSpice)

    // 1) Plain TCP to the spiceproxy daemon, then HTTP CONNECT.
    const socket = net.connect({ host: proxyHost, port: proxyPort })
    tcp = socket
    let connectAcked = false
    let connectBuf = ''

    socket.on('connect', () => {
      // Proxmox's spiceproxy reads the connect string from the HOST HEADER
      // (verify_spice_connect_url($request->header('Host'))), NOT the CONNECT
      // request line. So the Host header MUST carry the proxyticket:tlsPort,
      // not the proxy host:3128 — otherwise it 401s "invalid ticket". A valid
      // ticket on any cluster node re-proxies to the VM's owning node.
      const target = `${proxyticket}:${tlsPort}`
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
    })

    socket.on('data', (chunk) => {
      if (connectAcked) return // shouldn't happen; tls owns the socket after upgrade
      connectBuf += chunk.toString('binary')
      const headerEnd = connectBuf.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const statusLine = connectBuf.split('\r\n')[0]
      if (!/^HTTP\/1\.[01] 200/.test(statusLine)) {
        console.error('[WS] SPICE CONNECT rejected:', statusLine)
        closeAll(4003, 'CONNECT rejected')
        return
      }
      connectAcked = true
      // Any bytes after the header belong to TLS; net rarely delivers them
      // here for a fresh CONNECT, but guard anyway.
      const leftover = Buffer.from(connectBuf.slice(headerEnd + 4), 'binary')

      // 2) TLS over the established tunnel. Validate against host-subject;
      // never silently disable verification in production. A connection
      // flagged insecure (self-signed PVE certs) opts out of verification,
      // mirroring the VNC/shell relay; the flag is computed (not a literal
      // false) so it tracks the connection setting rather than hard-coding it.
      const verifyTls = insecure !== true
      const tlsOpts: tls.ConnectionOptions = { socket, servername: undefined, rejectUnauthorized: verifyTls }
      if (verifyTls) {
        if (!ca || !hostSubject) {
          console.error('[WS] SPICE TLS params missing; refusing to connect')
          closeAll(4003, 'TLS params missing')
          return
        }
        tlsOpts.ca = ca
        tlsOpts.checkServerIdentity = (_host, cert) => {
          // Proxmox host-subject is the expected certificate subject DN.
          const subj = cert && cert.subject
            ? Object.entries(cert.subject).map(([k, v]) => `${k}=${v}`).join(',')
            : ''
          // Compare on the CN at minimum; accept if host-subject CN matches.
          const wantCn = (hostSubject.match(/CN=([^,]+)/) || [])[1]
          const gotCn = cert && cert.subject ? cert.subject.CN : undefined
          if (wantCn && gotCn && wantCn === gotCn) return undefined
          return new Error(`SPICE host-subject mismatch (want ${hostSubject}, got ${subj})`)
        }
      }

      const secured = tls.connect(tlsOpts, () => {
        upstreamReady = true
        // Flush browser SPICE-link bytes buffered during the CONNECT + TLS
        // handshake; spice-html5 sends its link message the instant the WS
        // opens, so dropping these would stall the link and fail the console.
        console.log(`[WS] SPICE upstream TLS established for ${sessionId}, flushing ${clientBuf.length} queued frame(s)`)
        clientBuf.drain((m) => { try { secured.write(m) } catch {} })
      })
      upstream = secured
      if (leftover.length) secured.write(leftover)

      secured.on('data', (d) => {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.send(d, { binary: true })
      })
      secured.on('close', () => closeAll(1000, ''))
      secured.on('error', (e) => {
        console.error('[WS] SPICE upstream error:', e.message)
        closeAll(4003, 'Upstream error')
      })
    })

    socket.on('error', (e) => {
      console.error('[WS] SPICE 3128 error:', e.message)
      closeAll(4003, '3128 unreachable')
    })

    return
  }

  // Route: /ws/console/{sessionId} - VM/CT console via session
  if (pathParts[1] === 'ws' && pathParts[2] === 'console' && pathParts[3]) {
    const sessionId = pathParts[3]

    console.log(`[WS] Console session: ${sessionId}`)

    try {
      // Récupérer les infos de session depuis l'API (internal call via localhost)
      const sessionRes = await fetch(`${INTERNAL_API_URL}/api/internal/console/consume`, {
        method: 'POST',
        headers: INTERNAL_HEADERS,
        body: JSON.stringify({ sessionId })
      })

      if (!sessionRes.ok) {
        const err = await sessionRes.text()
        console.error(`[WS] Session not found or expired: ${sessionId}`, err)
        clientWs.close(4001, 'Session not found or expired')
        return
      }

      const session = (await sessionRes.json()) as ConsoleSession
      const { baseUrl, port, ticket, node, apiToken } = session

      if (!baseUrl || !port || !ticket) {
        console.error('[WS] Invalid session data:', redactSession(session))
        clientWs.close(4002, 'Invalid session data')
        return
      }
      if (clientGone) {
        console.log(`[WS] Console client left before its session resolved: ${sessionId}`)
        return
      }

      // Construire l'URL WebSocket vers Proxmox
      const pveUrl = new URL(baseUrl)
      const wsProtocol = pveUrl.protocol === 'https:' ? 'wss:' : 'ws:'
      const pveWsUrl = `${wsProtocol}//${pveUrl.host}/api2/json/nodes/${encodeURIComponent(node)}/${session.type}/${session.vmid}/vncwebsocket?port=${port}&vncticket=${encodeURIComponent(ticket)}`

      // The connection's own certificate trust (tlsOptionsForSession),
      // permissive on a session that predates the fields (rolling deploy).
      const tlsOptions = tlsOptionsForSession(session)
      const rejectUnauthorized = tlsOptions.rejectUnauthorized

      console.log(`[WS] Connecting to Proxmox: ${pveWsUrl.replace(/vncticket=[^&]+/, 'vncticket=***')} (tls_verify: ${rejectUnauthorized})`)

      // Headers d'authentification pour Proxmox
      const wsHeaders: Record<string, string> = {
        'Origin': baseUrl
      }

      // Ajouter le token API si disponible
      if (apiToken) {
        wsHeaders['Authorization'] = `PVEAPIToken=${apiToken}`
      }

      // Se connecter à Proxmox
      const pveWs = new WebSocket(pveWsUrl, ['binary'], {
        ...tlsOptions,
        headers: wsHeaders
      })

      const unwatch = rightsWatcher.register(session.grant, (cause) => {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close(ACCESS_REVOKED_CODE, revokedReason(cause))
        if (pveWs.readyState === WebSocket.OPEN || pveWs.readyState === WebSocket.CONNECTING) pveWs.close()
      })

      // Gérer la connexion Proxmox
      pveWs.on('open', () => {
        console.log(`[WS] Connected to Proxmox for session: ${sessionId}`)
      })

      pveWs.on('message', (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data)
        }
      })

      pveWs.on('close', (code, reason) => {
        console.log(`[WS] Proxmox connection closed: ${code} ${reason}`)
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close()
        }
      })

      pveWs.on('error', (err) => {
        console.error('[WS] Proxmox WebSocket error:', err.message)
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close(4003, 'Proxmox connection error')
        }
      })

      // Relayer les messages du client vers Proxmox
      clientWs.on('message', (data, isBinary) => {
        if (pveWs.readyState === WebSocket.OPEN) {
          pveWs.send(data)
        }
      })

      clientWs.on('close', () => {
        console.log(`[WS] Client disconnected: ${sessionId}`)
        unwatch()
        if (pveWs.readyState === WebSocket.OPEN || pveWs.readyState === WebSocket.CONNECTING) {
          pveWs.close()
        }
      })

      clientWs.on('error', (err) => {
        console.error('[WS] Client WebSocket error:', err.message)
        if (pveWs.readyState === WebSocket.OPEN || pveWs.readyState === WebSocket.CONNECTING) {
          pveWs.close()
        }
      })

    } catch (err) {
      console.error('[WS] Error:', err)
      clientWs.close(4004, 'Internal error')
    }

    return
  }

  // Route: /ws/k8s-exec/{sessionId} - a terminal in a Kubernetes pod's container.
  if (pathParts[1] === 'ws' && pathParts[2] === 'k8s-exec' && pathParts[3]) {
    await handleK8sExec(clientWs, pathParts[3], {
      consume: async (sessionId) => {
        const res = await fetch(`${INTERNAL_API_URL}/api/internal/k8s-exec/consume`, {
          method: 'POST',
          headers: INTERNAL_HEADERS,
          body: JSON.stringify({ sessionId }),
        })
        return res.ok ? ((await res.json()) as ExecConnection) : null
      },
      report: (auditKey, stats) => fetch(`${INTERNAL_API_URL}/api/internal/k8s-exec/closed`, {
        method: 'POST',
        headers: INTERNAL_HEADERS,
        body: JSON.stringify({ auditKey, ...stats }),
      }),
      watch: (grant, close) => rightsWatcher.register(grant, (cause) => close(cause, revokedReason(cause))),
    })
    return
  }

  // Route inconnue
  console.error('[WS] Unknown route:', url.pathname)
  clientWs.close(4000, 'Invalid path')
}

// Standalone mode (for debugging): node ws-proxy.mts
if (import.meta.main) {
  const PORT = process.env.WS_PORT || 3001

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('WebSocket Proxy for noVNC/xterm.js (standalone debug mode)\n')
  })

  // This proxy listens on a port of its own (the page is served on PORT):
  // the page's origin is compared on its name alone.
  const wss = new WebSocketServer({
    server,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    verifyClient: (info, done) => done(wsOriginAllowed(info.req.headers, process.env, { anyPort: true }), 403, 'Forbidden'),
  })
  wss.on('connection', handleWsConnection)

  server.listen(PORT, () => {
    console.log(`[WS] Standalone proxy listening on port ${PORT}`)
  })
}
