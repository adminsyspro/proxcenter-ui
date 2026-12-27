// The kubectl relay: https://<proxcenter>/k8s-relay/<clusterId>/… is a
// Kubernetes API server for kubectl, served by start.mts on the same port as
// the UI. Each call carries a `pxck_` token; the app checks it
// (/api/internal/k8s-relay/authorize) and answers with the identity the
// orchestrator acts under, cached here 30 seconds. The call then goes to the
// orchestrator, which impersonates the user in the cluster.
//
// Plain calls (get, apply, logs -f, watch) are streamed both ways. Upgraded
// ones (exec, attach, port-forward, over WebSocket or SPDY) become a raw
// tunnel once the request is written: the orchestrator answers the upgrade.
// The request goes out with its raw headers, repeated ones kept apart (SPDY
// negotiates with several X-Stream-Protocol-Version headers).

import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'

import { relayPeer } from './proxy-relay.mts'

/** The app's answer about a token. */
export interface RelayVerdict {
  ok: boolean
  status?: number
  reason?: string
  message?: string
  identity?: string
  cacheMs?: number
}

/** The refusal a call is answered with. */
interface Refusal { code: number; reason: string; message: string }

export const PATH_PREFIX = '/k8s-relay/'
const IDENTITY_HEADER = 'X-Pxc-Relay-Identity'
const TOKEN_PREFIX = 'pxck_'
const CLUSTER_ID = /^[A-Za-z0-9_-]{1,64}$/
const MAX_CACHE = 10000
const AUTHORIZE_TIMEOUT_MS = 15000
const CONNECT_TIMEOUT_MS = 10000
/** The orchestrator's answer to an upgrade, status line and headers, at most. */
const MAX_UPGRADE_ANSWER = 16 * 1024
// Refused tokens per client address and window: past it, the address has
// no unknown token checked until the window ends. Only refusals count, and a
// token the app accepted lately is always checked again, so the users of an
// address several clients share (a NAT, a VPN, Docker's published port) keep
// their kubectl while someone tries tokens from it.
const REFUSALS_PER_ADDRESS = 120
const REFUSAL_WINDOW_MS = 60_000
/** How long a token the app accepted is checked again whatever its address did. */
const ACCEPTED_MEMORY_MS = 24 * 3600_000
// The first segments of what kubectl calls on an API server: nothing else is
// relayed (behind a server URL with a path, another root would reach the
// proxy's own API, where the impersonation does not apply).
const API_ROOTS = new Set(['api', 'apis', 'version', 'openapi', 'healthz', 'livez', 'readyz'])

// What the client sent that must never reach the orchestrator: its
// credential, anything that names someone else, and what the orchestrator
// reads as coming from ProxCenter. Hop-by-hop headers of a plain call too.
const DROPPED = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'x-pxc-relay-identity',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-ssl', 'x-real-ip', 'forwarded',
  'x-actor-user-id', 'x-actor-email', 'x-actor-kind', 'x-actor-token-id', 'x-tenant-id',
])
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host'])
// What reaches kubectl of the orchestrator's answer to a plain call, by name:
// what a Kubernetes API server and kubectl use, nothing the cluster (or a
// proxy in front of it) could set on ProxCenter's origin, like a cookie.
const RELAYED_ANSWER_HEADERS = new Map([
  'Content-Type', 'Content-Length', 'Content-Encoding', 'Content-Disposition', 'Cache-Control', 'Date', 'ETag',
  'Last-Modified', 'Expires', 'Vary', 'Warning', 'Retry-After', 'Location', 'WWW-Authenticate', 'Audit-Id',
  'X-Content-Type-Options', 'X-Kubernetes-PF-FlowSchema-UID', 'X-Kubernetes-PF-PriorityLevel-UID',
].map((name) => [name.toLowerCase(), name]))
const SET_COOKIE_LINE = /^set-cookie2?\s*:/i
// Set on every plain answer, the relay's own refusals included. The relay
// serves what a cluster answers (a Service's pages through services/proxy)
// on ProxCenter's origin: a browser brought to such an answer renders it in
// an opaque origin, without scripts, and never guesses its type. kubectl
// ignores both headers.
const ISOLATION_HEADERS = { 'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff' }

/** The head of an upgrade answer without the cookies it would set on ProxCenter's origin. */
export function upgradeAnswerHead(head: Buffer): Buffer {
  const text = head.toString('latin1')
  const end = text.indexOf('\r\n\r\n')
  const lines = text.slice(0, end).split('\r\n').filter((line, i) => i === 0 || !SET_COOKIE_LINE.test(line))
  return Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'), head.subarray(end + 4)])
}

/**
 * Whether the API path (after /k8s-relay/<cluster>/) may go on: a known
 * root, no dot segment (encoded or not), no encoded slash, no empty segment
 * but a trailing slash.
 */
export function relayedPath(apiPath: string): boolean {
  const segs = apiPath.split('/')
  for (let i = 0; i < segs.length; i++) {
    let s: string
    try { s = decodeURIComponent(segs[i]) } catch { return false }
    if (s.includes('/') || s === '.' || s === '..' || (s === '' && i !== segs.length - 1)) return false
    if (i === 0 && !API_ROOTS.has(s)) return false
  }
  return true
}

/** The cluster id and whether the path is the relay's at all; refusedPath when it is not the Kubernetes API. */
export function parsePath(url: string | undefined): { clusterId: string | null; refusedPath?: boolean } | null {
  const pathname = String(url || '').split('?')[0]
  if (!pathname.startsWith(PATH_PREFIX)) return null
  const rest = pathname.slice(PATH_PREFIX.length)
  const slash = rest.indexOf('/')
  const id = slash < 0 ? rest : rest.slice(0, slash)
  if (!CLUSTER_ID.test(id)) return { clusterId: null }
  return relayedPath(slash < 0 ? '' : rest.slice(slash + 1)) ? { clusterId: id } : { clusterId: id, refusedPath: true }
}

export const isRelayPath = (url: string | undefined) => String(url || '').split('?')[0].startsWith(PATH_PREFIX)

function bearer(req: http.IncomingMessage): string | null {
  const h = req.headers.authorization
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return null
  const token = h.slice(7).trim()
  return token.startsWith(TOKEN_PREFIX) ? token : null
}

/** A Kubernetes Status, which kubectl prints as the error. */
export function statusBody(code: number, reason: string, message: string): string {
  return JSON.stringify({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message, reason, code })
}

/**
 * The headers of the call to the orchestrator, as a raw list, with ProxCenter's
 * own added. The hop-by-hop ones are this hop's to write: an upgrade carries
 * the protocol the client asked for and a Connection header naming it alone.
 */
export function forwardHeaders(rawHeaders: string[], extra: Record<string, string>, { upgrade }: { upgrade: boolean }): string[] {
  const out: string[] = []
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]
    const lower = name.toLowerCase()
    if (DROPPED.has(lower) || lower.startsWith('impersonate-')) continue
    if (HOP_BY_HOP.has(lower) && !(upgrade && lower === 'upgrade')) continue
    out.push(name, rawHeaders[i + 1])
  }
  if (upgrade) out.push('Connection', 'Upgrade')
  for (const [k, v] of Object.entries(extra)) out.push(k, v)
  return out
}

function isLoopback(addr: string): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

/** What an address counts under: itself, or the /64 of an IPv6 one (a client holds a whole /64). */
export function addressKey(ip: string): string {
  if (!net.isIPv6(ip)) return ip
  const split = (part: string) => (part ? part.split(':') : [])
  let groups = split(ip)
  if (ip.includes('::')) {
    const [head, tail] = ip.split('::')
    const h = split(head)
    const t = split(tail)
    groups = [...h, ...new Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t]
  }
  return `${groups.slice(0, 4).map(g => g.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`
}

/**
 * The kubectl client's address: the socket's, or what a reverse proxy on the
 * same host says (nginx in front of ProxCenter), never what a remote client
 * claims: X-Real-IP, which the proxy sets, or else the LAST address of
 * X-Forwarded-For, the one the proxy appended (the first ones come from the
 * client).
 *
 * Behind the HAProxy of an HA node (proxy-relay.mts) it is the address HAProxy
 * announced, or with more trusted proxies in front of the node the
 * X-Forwarded-For entry the outermost of them added, as everywhere else in
 * ProxCenter (src/lib/net/clientIp.ts).
 */
export function clientIp(req: http.IncomingMessage, trustedProxies = 1): string {
  const peer = relayPeer(req.socket)
  if (peer && !isLoopback(peer)) {
    if (!(trustedProxies > 1)) return peer
    const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map((h) => h.trim()).filter(Boolean)
    const hop = hops[hops.length - trustedProxies]
    return hop && net.isIP(hop) ? hop : peer
  }
  const addr = req.socket?.remoteAddress || ''
  if (isLoopback(addr)) {
    const real = req.headers['x-real-ip']
    if (typeof real === 'string' && net.isIP(real.trim())) return real.trim()
    const xff = req.headers['x-forwarded-for']
    const last = typeof xff === 'string' ? (xff.split(',').pop() ?? '').trim() : ''
    if (last && net.isIP(last)) return last
  }
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr
}

export interface K8sRelayOptions {
  /** Where the app answers (http://localhost:PORT). */
  internalApiUrl: string
  /** The internal caller's headers (APP_SECRET). */
  internalHeaders: Record<string, string>
  orchestratorUrl: string
  /** The orchestrator's API key. */
  apiKey: string
  /** The "Trusted reverse proxies" policy. */
  trustedProxies?: () => Promise<number> | undefined
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>
  now?: () => number
}

interface CacheEntry { until?: number; result?: RelayVerdict; pending?: Promise<RelayVerdict> }

export function createK8sRelay(opts: K8sRelayOptions) {
  const fetchImpl = opts.fetchImpl || fetch
  const now = opts.now || Date.now
  /** Null without an orchestrator: admit() refuses every call then. */
  const upstream = opts.orchestratorUrl ? new URL(opts.orchestratorUrl) : null
  /** sha256(token)|cluster|ip → { until, result } or { pending } */
  const cache = new Map<string, CacheEntry>()
  /** Raised by forget(): an answer asked before it is not kept. */
  let generation = 0
  /** client address (an IPv6 one by its /64) → { from, refusals } of its current window */
  const refusalsByAddress = new Map<string, { from: number; refusals: number }>()
  /** Tokens being checked now, by address: they count against its cap before their answer. */
  const checking = new Map<string, number>()
  /** sha256(token)|cluster → until when an unknown-token cap does not apply to it */
  const accepted = new Map<string, number>()

  /** Drops the oldest entry of a full map. */
  const dropOldest = (map: Map<string, unknown>) => {
    const oldest = map.keys().next()
    if (!oldest.done) map.delete(oldest.value)
  }

  const windowOf = (ip: string, t: number) => {
    const w = refusalsByAddress.get(addressKey(ip))
    return w && t - w.from < REFUSAL_WINDOW_MS ? w : null
  }

  /** Whether a token not accepted lately may be checked for this address. */
  function mayAsk(ip: string, tokenKey: string): boolean {
    const t = now()
    if ((accepted.get(tokenKey) ?? 0) > t) return true
    const w = windowOf(ip, t)
    return (w ? w.refusals : 0) + (checking.get(addressKey(ip)) ?? 0) < REFUSALS_PER_ADDRESS
  }

  /** Counts a token being checked for this address, until the returned function is called. */
  function startCheck(ip: string): () => void {
    const k = addressKey(ip)
    checking.set(k, (checking.get(k) ?? 0) + 1)
    return () => {
      const left = (checking.get(k) ?? 1) - 1
      if (left > 0) checking.set(k, left)
      else checking.delete(k)
    }
  }

  function countRefusal(ip: string) {
    const t = now()
    const k = addressKey(ip)
    let w = windowOf(ip, t)
    if (!w) {
      refusalsByAddress.delete(k)
      if (refusalsByAddress.size >= MAX_CACHE) {
        for (const [key, old] of refusalsByAddress) if (t - old.from >= REFUSAL_WINDOW_MS) refusalsByAddress.delete(key)
        if (refusalsByAddress.size >= MAX_CACHE) dropOldest(refusalsByAddress)
      }
      w = { from: t, refusals: 0 }
      refusalsByAddress.set(k, w)
    }
    w.refusals++
  }

  function remember(tokenKey: string) {
    accepted.delete(tokenKey)
    if (accepted.size >= MAX_CACHE) dropOldest(accepted)
    accepted.set(tokenKey, now() + ACCEPTED_MEMORY_MS)
  }

  async function askApp(token: string, clusterId: string, ip: string): Promise<RelayVerdict> {
    try {
      const res = await fetchImpl(`${opts.internalApiUrl}/api/internal/k8s-relay/authorize`, {
        method: 'POST',
        headers: { ...opts.internalHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, clusterId, clientIp: ip }),
        signal: AbortSignal.timeout(AUTHORIZE_TIMEOUT_MS),
      })
      const body = (await res.json().catch(() => null)) as RelayVerdict | null
      if (res.ok && body && typeof body.ok === 'boolean') return body
    } catch {
      // The app did not answer: refused below, never let through.
    }
    return { ok: false, status: 502, reason: 'BadGateway', message: 'ProxCenter could not check the kubectl token, try again' }
  }

  /** The app's verdict on a token, from the cache when it is fresh. Refusals are not cached. */
  async function authorize(token: string, clusterId: string, ip: string): Promise<RelayVerdict> {
    const tokenKey = `${crypto.createHash('sha256').update(token).digest('hex')}|${clusterId}`
    const key = `${tokenKey}|${ip}`
    const hit = cache.get(key)
    if (hit?.pending) return hit.pending
    if (hit?.result && (hit.until ?? 0) > now()) return hit.result
    if (!mayAsk(ip, tokenKey)) return { ok: false, status: 429, reason: 'TooManyRequests', message: 'too many refused kubectl tokens from this address, try again in a minute' }
    const endCheck = startCheck(ip)
    const asked = generation
    const pending = askApp(token, clusterId, ip)
    cache.set(key, { pending })
    const result = await pending
    endCheck()
    if (result.ok) remember(tokenKey)
    else if (result.status === 401 || result.status === 403) countRefusal(ip)
    if (asked !== generation) return result
    const cacheMs = result.cacheMs ?? 0
    if (result.ok && cacheMs > 0) {
      cache.delete(key)
      if (cache.size >= MAX_CACHE) dropOldest(cache)
      cache.set(key, { until: now() + cacheMs, result })
    } else {
      cache.delete(key)
    }
    return result
  }

  function upstreamHeaders(target: URL, identity: string) {
    const h: Record<string, string> = { [IDENTITY_HEADER]: identity, Host: target.host }
    if (opts.apiKey) h['X-API-Key'] = opts.apiKey
    return h
  }

  /** The identity a call goes on with and where to, or the refusal to answer with. */
  async function admit(req: http.IncomingMessage): Promise<{ identity: string; target: URL } | Refusal> {
    const parsed = parsePath(req.url)
    if (!parsed?.clusterId) return { code: 404, reason: 'NotFound', message: 'no such cluster on this ProxCenter kubectl relay' }
    if (parsed.refusedPath) return { code: 404, reason: 'NotFound', message: 'only the Kubernetes API is served by the ProxCenter kubectl relay' }
    if (!upstream) return { code: 503, reason: 'ServiceUnavailable', message: 'the kubectl relay needs the ProxCenter orchestrator' }
    const token = bearer(req)
    if (!token) return { code: 401, reason: 'Unauthorized', message: 'a ProxCenter kubectl token (pxck_) is required' }
    const trustedProxies = relayPeer(req.socket) ? await opts.trustedProxies?.() : 1
    const verdict = await authorize(token, parsed.clusterId, clientIp(req, trustedProxies))
    if (!verdict.ok || !verdict.identity) return { code: verdict.status || 502, reason: verdict.reason || 'BadGateway', message: verdict.message || 'refused' }
    return { identity: verdict.identity, target: upstream }
  }

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const verdict = await admit(req)
    if ('code' in verdict) {
      res.writeHead(verdict.code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...ISOLATION_HEADERS })
      res.end(statusBody(verdict.code, verdict.reason, verdict.message))
      req.resume()
      return
    }
    const { target } = verdict
    const client = target.protocol === 'https:' ? https : http
    const headers = forwardHeaders(req.rawHeaders, upstreamHeaders(target, verdict.identity), { upgrade: false })
    // Node frames a body of unknown length by itself for some methods only
    // (not GET, HEAD, DELETE or OPTIONS): the framing the client used is said
    // again on this hop.
    if (req.headers['transfer-encoding'] !== undefined) headers.push('Transfer-Encoding', 'chunked')
    const out = client.request({
      // One connection per call, closed with it.
      agent: false,
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers,
    })
    out.on('response', (up) => {
      // The names written are the list's own, never what the answer carried.
      for (const [lower, name] of RELAYED_ANSWER_HEADERS) {
        if (up.headers[lower] !== undefined) res.setHeader(name, up.headers[lower])
      }
      for (const [name, value] of Object.entries(ISOLATION_HEADERS)) res.setHeader(name, value)
      res.statusCode = up.statusCode || 502
      // Streams (watch, logs -f) reach kubectl as they come.
      res.flushHeaders()
      up.pipe(res)
      up.on('error', () => res.destroy())
    })
    out.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json', ...ISOLATION_HEADERS })
        res.end(statusBody(502, 'BadGateway', 'the ProxCenter orchestrator did not answer'))
      } else {
        res.destroy()
      }
    })
    // kubectl going away ends the call upstream (a watch, a logs -f).
    res.on('close', () => { if (!res.writableFinished) out.destroy() })
    req.pipe(out)
  }

  function refuseUpgrade(socket: net.Socket, code: number, reason: string, message: string) {
    const body = statusBody(code, reason, message)
    socket.end(
      `HTTP/1.1 ${code} ${http.STATUS_CODES[code] || 'Error'}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    )
    // A client that keeps its own half open does not hold the socket.
    socket.setTimeout(5000, () => socket.destroy())
  }

  async function handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy())
    const verdict = await admit(req)
    if ('code' in verdict) { refuseUpgrade(socket, verdict.code, verdict.reason, verdict.message); return }
    const { target } = verdict
    const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80)
    let refused = false
    const onConnect = () => {
      up.setTimeout(0)
      const headers = forwardHeaders(req.rawHeaders, upstreamHeaders(target, verdict.identity), { upgrade: true })
      let lines = `${req.method} ${req.url} HTTP/1.1\r\n`
      for (let i = 0; i + 1 < headers.length; i += 2) lines += `${headers[i]}: ${String(headers[i + 1]).replace(/[\r\n]/g, '')}\r\n`
      up.write(`${lines}\r\n`)
      // What the client sends next waits for the orchestrator's 101: on any
      // other answer the connection ends there, so a request pipelined behind
      // a refused upgrade never reaches the orchestrator without its token.
      const early = head && head.length ? [head] : []
      const keep = (d: Buffer) => { early.push(d) }
      socket.on('data', keep)
      let answer: Buffer = Buffer.alloc(0)
      const onAnswer = (d: Buffer) => {
        answer = Buffer.concat([answer, d])
        const end = answer.indexOf('\r\n\r\n')
        if (end < 0) {
          if (answer.length > MAX_UPGRADE_ANSWER) { up.destroy(); socket.destroy() }
          return
        }
        up.off('data', onAnswer)
        socket.off('data', keep)
        socket.write(upgradeAnswerHead(answer))
        if (!answer.subarray(0, 13).toString('latin1').startsWith('HTTP/1.1 101 ')) {
          refused = true
          socket.on('data', () => {})
          up.on('data', (b) => socket.write(b))
          up.on('end', () => socket.end())
          return
        }
        for (const b of early) up.write(b)
        up.pipe(socket)
        socket.pipe(up)
      }
      up.on('data', onAnswer)
    }
    const up = target.protocol === 'https:'
      ? tls.connect({ host: target.hostname, port, servername: net.isIP(target.hostname) ? undefined : target.hostname }, onConnect)
      : net.connect({ host: target.hostname, port }, onConnect)
    up.setTimeout(CONNECT_TIMEOUT_MS, () => up.destroy())
    up.on('error', () => {
      if (!socket.destroyed && socket.bytesWritten === 0) refuseUpgrade(socket, 502, 'BadGateway', 'the ProxCenter orchestrator did not answer')
      else socket.destroy()
    })
    up.on('close', () => { if (refused) socket.end(); else socket.destroy() })
    socket.on('close', () => up.destroy())
  }

  /** Every token is checked again at its next call. */
  function forget() {
    generation++
    cache.clear()
  }

  return { handleRequest, handleUpgrade, forget }
}
