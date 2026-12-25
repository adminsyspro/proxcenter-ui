// Pod terminal relay of the console WebSocket proxy (/ws/k8s-exec/{sessionId}).
//
// The browser speaks the termproxy framing XTermShell already uses for node
// shells ("0:<len>:<data>" for input, "1:<cols>:<rows>:" for a resize); the
// Kubernetes API speaks the v4.channel.k8s.io exec protocol (one byte of
// channel, then the data: 0 stdin, 1 stdout, 2 stderr, 3 status, 4 resize).
// This module translates between the two. The connection parameters come
// from /api/internal/k8s-exec/consume: the API server's address was resolved
// and checked by the app, and the dial goes to that address only, under the
// original TLS name, so nothing is resolved again here.

import tls from 'node:tls'

import { WebSocket, type ClientOptions, type RawData } from 'ws'

import { ACCESS_REVOKED_CODE, errorText, type ConsoleGrant, type RevokeListener } from './ws-console-rights.mts'

export const EXEC_PROTOCOL = 'v4.channel.k8s.io'
export const MAX_PER_USER = 5
export const MAX_TOTAL = 30
export const IDLE_MS = 30 * 60 * 1000
export const MAX_DURATION_MS = 8 * 60 * 60 * 1000
/** A keystroke or a paste: a bigger input frame is dropped. */
const MAX_INPUT_BYTES = 64 * 1024

const CHANNEL = { stdin: 0, stdout: 1, stderr: 2, status: 3, resize: 4 }

/** What /api/internal/k8s-exec/consume answers. */
export interface ExecConnection {
  endpoint: { ip: string; port: number; servername?: string }
  path: string
  insecure?: boolean
  caData?: string
  certData?: string
  keyData?: string
  token?: string
  userKey?: string
  auditKey: string
  grant?: ConsoleGrant
}

export interface ExecStats {
  reason: string
  cause?: string
  bytesIn: number
  bytesOut: number
  durationMs: number
}

export interface ExecDeps {
  consume: (sessionId: string) => Promise<ExecConnection | null>
  report: (auditKey: string, stats: ExecStats) => unknown
  watch?: (grant: ConsoleGrant | undefined, close: (cause: string | undefined, reason: string) => void) => () => void
  log?: Pick<Console, 'error'>
  connect?: (url: string, protocols: string[], opts: ClientOptions) => WebSocket
  now?: () => number
}

/** Sessions open in this process, by opener. */
export const active = new Map<string, Set<symbol>>()

function activeCount() {
  let n = 0
  for (const set of active.values()) n += set.size
  return n
}

/** Takes a slot for the opener, or returns why not. */
function acquire(userKey: string, token: symbol): string | null {
  const mine = active.get(userKey) || new Set<symbol>()
  if (mine.size >= MAX_PER_USER) return 'Too many terminal sessions for this user'
  if (activeCount() >= MAX_TOTAL) return 'Too many terminal sessions'
  mine.add(token)
  active.set(userKey, mine)
  return null
}

function release(userKey: string, token: symbol) {
  const mine = active.get(userKey)
  if (!mine) return
  mine.delete(token)
  if (!mine.size) active.delete(userKey)
}

/**
 * One browser frame as a Kubernetes frame: stdin for "0:<len>:<data>", a
 * resize for "1:<cols>:<rows>:", null for anything else (ignored).
 */
export function translateInput(raw: RawData | string): Buffer | null {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
  if (text.length > MAX_INPUT_BYTES) return null
  if (text.startsWith('0:')) {
    const sep = text.indexOf(':', 2)
    if (sep < 0) return null
    return Buffer.concat([Buffer.from([CHANNEL.stdin]), Buffer.from(text.slice(sep + 1), 'utf8')])
  }
  if (text.startsWith('1:')) {
    const [, cols, rows] = text.split(':')
    const width = Number.parseInt(cols, 10)
    const height = Number.parseInt(rows, 10)
    if (!(width > 0 && width < 1000 && height > 0 && height < 1000)) return null
    return Buffer.concat([Buffer.from([CHANNEL.resize]), Buffer.from(JSON.stringify({ Width: width, Height: height }))])
  }
  return null
}

/** The message of a status frame that is not a success, or null. */
export function statusMessage(payload: Buffer): string | null {
  try {
    const status = JSON.parse(payload.toString('utf8'))
    if (status && status.status === 'Success') return null
    return typeof status?.message === 'string' ? status.message.slice(0, 500) : 'command failed'
  } catch {
    return 'command failed'
  }
}

/** ws options of the upstream socket: dial the pinned address, keep the TLS name. */
export function upstreamOptions(conn: ExecConnection): ClientOptions {
  const { endpoint } = conn
  const tlsOptions: tls.ConnectionOptions = {
    host: endpoint.ip,
    port: endpoint.port,
    rejectUnauthorized: !conn.insecure,
  }
  if (endpoint.servername) tlsOptions.servername = endpoint.servername
  if (conn.caData && !conn.insecure) tlsOptions.ca = `${tls.rootCertificates.join('\n')}\n${conn.caData}`
  if (conn.certData && conn.keyData) {
    tlsOptions.cert = conn.certData
    tlsOptions.key = conn.keyData
  }
  const headers: Record<string, string> = {}
  if (conn.token) headers.Authorization = `Bearer ${conn.token}`
  return {
    headers,
    handshakeTimeout: 10_000,
    followRedirects: false,
    perMessageDeflate: false,
    createConnection: () => tls.connect(tlsOptions),
  }
}

export function upstreamUrl(conn: ExecConnection): string {
  const host = conn.endpoint.servername || (conn.endpoint.ip.includes(':') ? `[${conn.endpoint.ip}]` : conn.endpoint.ip)
  return `wss://${host}:${conn.endpoint.port}${conn.path}`
}

/**
 * Relays one browser socket to a pod's exec stream. `consume(sessionId)`
 * resolves the connection parameters, `report(auditKey, stats)` is told the
 * end once. `watch(grant, close)` has the opener's rights checked again while
 * the terminal stays open and calls `close(cause, reason)` when they are
 * withdrawn (roadmap#298); it returns the function that stops watching.
 * `connect` and `now` are seams for the tests.
 */
export async function handleK8sExec(clientWs: WebSocket, sessionId: string, deps: ExecDeps): Promise<void> {
  const { consume, report, watch = () => () => {}, log = console, connect = (url, protocols, opts) => new WebSocket(url, protocols, opts), now = Date.now } = deps
  // The browser may leave while the session is fetched (a tab closed, React's
  // double mount in dev): its close event would be missed, and the exec
  // stream opened for nobody would hold a slot until the idle timeout.
  let clientGone = clientWs.readyState !== WebSocket.OPEN
  const markGone = () => { clientGone = true }
  clientWs.once('close', markGone)
  let conn: ExecConnection | null
  try {
    conn = await consume(sessionId)
  } catch (err) {
    log.error('[WS] k8s exec consume error:', errorText(err))
    clientWs.close(4004, 'Internal error')
    return
  }
  if (!conn || !conn.endpoint || !conn.endpoint.ip || !conn.path || !conn.auditKey) {
    clientWs.close(4001, 'Session not found or expired')
    return
  }
  clientWs.removeListener('close', markGone)
  if (clientGone || clientWs.readyState !== WebSocket.OPEN) {
    Promise.resolve(report(conn.auditKey, { reason: 'client', bytesIn: 0, bytesOut: 0, durationMs: 0 })).catch(err => {
      log.error('[WS] k8s exec report error:', errorText(err))
    })
    return
  }
  const token = Symbol(sessionId)
  const refused = acquire(conn.userKey || 'anonymous', token)
  if (refused) {
    clientWs.close(4008, refused)
    Promise.resolve(report(conn.auditKey, { reason: 'refused', bytesIn: 0, bytesOut: 0, durationMs: 0 })).catch(err => {
      log.error('[WS] k8s exec report error:', errorText(err))
    })
    return
  }

  const startedAt = now()
  let bytesIn = 0
  let bytesOut = 0
  let ended = false
  let idleTimer: NodeJS.Timeout | undefined
  let maxTimer: NodeJS.Timeout | undefined
  let upstream: WebSocket | null = null
  let unwatch = () => {}

  const end = (reason: string, code: number, message: string, extra: { cause?: string } = {}) => {
    if (ended) return
    ended = true
    clearTimeout(idleTimer)
    clearTimeout(maxTimer)
    unwatch()
    release(conn.userKey || 'anonymous', token)
    if (clientWs.readyState === WebSocket.OPEN) clientWs.close(code, message)
    if (upstream && (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING)) upstream.terminate()
    Promise.resolve(report(conn.auditKey, { reason, ...extra, bytesIn, bytesOut, durationMs: now() - startedAt })).catch(err => {
      log.error('[WS] k8s exec report error:', errorText(err))
    })
  }
  const touch = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => end('idle', 4010, 'Closed after 30 minutes without activity'), IDLE_MS)
  }
  maxTimer = setTimeout(() => end('max_duration', 4011, 'Closed after 8 hours'), MAX_DURATION_MS)
  touch()
  unwatch = watch(conn.grant, (cause, message) => end('revoked', ACCESS_REVOKED_CODE, message, { cause }))

  upstream = connect(upstreamUrl(conn), [EXEC_PROTOCOL], upstreamOptions(conn))

  upstream.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
    if (!buf.length) return
    const channel = buf[0]
    const payload = buf.subarray(1)
    if (channel === CHANNEL.stdout || channel === CHANNEL.stderr) {
      bytesOut += payload.length
      touch()
      if (clientWs.readyState === WebSocket.OPEN && payload.length) clientWs.send(payload, { binary: true })
    } else if (channel === CHANNEL.status) {
      const message = statusMessage(payload)
      if (message && clientWs.readyState === WebSocket.OPEN) clientWs.send(Buffer.from(`\r\n${message}\r\n`), { binary: true })
      end('cluster', 1000, message ? 'Command failed' : 'Session ended')
    }
  })
  upstream.on('unexpected-response', (_req, res) => {
    log.error(`[WS] k8s exec refused by the API server: HTTP ${res.statusCode}`)
    end('error', 4003, res.statusCode === 403 ? 'Forbidden by the cluster' : `Cluster answered HTTP ${res.statusCode}`)
  })
  upstream.on('error', (err) => {
    log.error('[WS] k8s exec upstream error:', errorText(err))
    end('error', 4003, 'Cluster connection error')
  })
  upstream.on('close', () => end('cluster', 1000, 'Session ended'))

  clientWs.on('message', (data) => {
    if (!upstream || upstream.readyState !== WebSocket.OPEN) return
    const frame = translateInput(data)
    if (!frame) return
    if (frame[0] === CHANNEL.stdin) {
      bytesIn += frame.length - 1
      touch()
    }
    upstream.send(frame)
  })
  clientWs.on('close', () => end('client', 1000, ''))
  clientWs.on('error', () => end('client', 1000, ''))
}
