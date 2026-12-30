#!/usr/bin/env node
/**
 * Broker listener (roadmap#285): the separate HTTPS port through which VDI
 * portals reach ProxCenter's /broker/v1 API.
 *
 * It authenticates and does not authorize: each request must carry a compact
 * JWS signed by a paired portal (see broker-verify.mts). A verified HTTP request
 * is rewritten to /api/broker/v1/... and handed to Next with the verified
 * identity in x-pxc-broker-identity and the per-boot secret in
 * x-pxc-broker-token; the routes decide. It carries no WebSocket: a portal
 * reaches the desktops itself, and any upgrade is refused with 404.
 *
 * Run by start.mts in production (same process as Next) and as
 * `node broker-listener.mts` in development (own process, talking to Next on
 * localhost). Only node:crypto and node:http(s).
 */

import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import net from 'node:net'
import type { Duplex } from 'node:stream'

import {
  buildSourceMatcher, BrokerConfigError, createReplayCache, normalizeIp, verifyBrokerRequest,
  type BrokerPortal, type VerifiedRequest, type VerifyInput, type VerifyResult,
} from './broker-verify.mts'

const MAX_BODY = 64 * 1024
const MAX_RESOLVE_BODY = 320 * 1024
const RESOLVE_PATH = '/broker/v1/me/resolve'
const HTTP_METHODS = new Set<string | undefined>(['GET', 'POST', 'PUT'])
const DEFAULT_REFRESH_MS = 30_000
/** A client has this long for its TLS handshake, and as long for the headers of a request. */
const HANDSHAKE_TIMEOUT_MS = 15_000
const REPLAY_TTL_MS = 60_000
const REFUSED_SOURCE_LOG_MS = 10 * 60_000
const MAX_REFUSED_SOURCES = 1000

const SEGMENT = /^[A-Za-z0-9._~-]+$/

/** What /api/internal/vdi/broker-config answers. It crosses HTTP: each field is checked where it is read. */
export interface BrokerConfig {
  enabled?: boolean
  certPem?: string | null
  keyPem?: string | null
  fingerprint?: string | null
  portals?: ({ id?: string; publicKeyPem?: string; allowedCidrs?: string[] } | null)[]
}

export interface BrokerListenerDeps {
  port: number
  getConfig: () => Promise<BrokerConfig>
  /** Next's handler, or a relay to it. */
  dispatch: (req: http.IncomingMessage, res: http.ServerResponse) => unknown
  refreshMs?: number
  /** Default VDI_BROKER_HOST, else 127.0.0.1. */
  host?: string
  handshakeTimeout?: number
  /** Default VDI_BROKER_INTERNAL_TOKEN, read at each request. */
  internalToken?: string
  verify?: (input: VerifyInput) => VerifyResult
  rateNow?: () => number
  log?: Pick<Console, 'error' | 'warn' | 'info'>
}

/** The message of an error, or what was thrown when it has none. */
const messageOf = (e: unknown): unknown => (e as Error | null | undefined)?.message || e

/**
 * The part of a request target before any query, when it is a plain
 * /broker/v1/ path (no encoded bytes, no dot segments, no empty segments);
 * null otherwise. A path this strict can only be what a portal signed.
 */
export function cleanBrokerPath(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const q = url.indexOf('?')
  const path = q === -1 ? url : url.slice(0, q)
  if (!path.startsWith('/broker/v1/') || path.length > 512) return null
  const segments = path.slice(1).split('/')
  for (const s of segments) {
    if (!SEGMENT.test(s) || s === '.' || s === '..') return null
  }
  return path
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: http.OutgoingHttpHeaders = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers })
  res.end(text)
}

/**
 * Answers on a socket the HTTP server no longer looks after, then lets go of it:
 * nobody would see its client leave. What the client still sends is read and
 * dropped, as closing over unread bytes could cost it the answer.
 */
function answerAndClose(socket: Duplex, response: string) {
  socket.on('error', () => {})
  socket.on('finish', () => socket.destroy())
  socket.resume()
  socket.end(response)
}

/** The answer to any request to upgrade to a WebSocket. */
function refuseUpgrade(socket: Duplex) {
  const text = '{"error":"not_found"}'
  answerAndClose(socket, `HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: ${text.length}\r\nConnection: close\r\n\r\n${text}`)
}

/**
 * Says whether `key` is to be logged at `now` (ms): once per period. At most
 * `max` keys are remembered, and nothing new is logged while they all stand,
 * so whoever makes up keys fills neither the memory nor the log.
 */
export function createLogMemory(periodMs: number, max: number): (key: string, now: number) => boolean {
  const logged = new Map<string, number>() // key -> when it was logged (ms), the oldest first
  return (key, now) => {
    for (const [k, at] of logged) {
      if (now - at < periodMs) break
      logged.delete(k)
    }
    if (logged.has(key) || logged.size >= max) return false
    logged.set(key, now)
    return true
  }
}

export function createBrokerListener(deps: BrokerListenerDeps) {
  const {
    port,
    getConfig,
    dispatch,
    refreshMs = DEFAULT_REFRESH_MS,
    handshakeTimeout = HANDSHAKE_TIMEOUT_MS,
    // Loopback unless VDI_BROKER_HOST says otherwise: exposing the listener
    // is a deliberate choice of the admin (start.mts and the standalone entry
    // both go through here).
    host = process.env.VDI_BROKER_HOST || '127.0.0.1',
    verify = verifyBrokerRequest,
    rateNow = Date.now,
    log = console,
  } = deps
  const tokenOf = () => (deps.internalToken !== undefined ? deps.internalToken : process.env.VDI_BROKER_INTERNAL_TOKEN || '')

  const replay = createReplayCache(REPLAY_TTL_MS)
  let state: { enabled: boolean; portals: Map<string, BrokerPortal>; fingerprint: string | null } = { enabled: false, portals: new Map(), fingerprint: null }
  let server: https.Server | null = null
  let timer: NodeJS.Timeout | null = null
  let stopped = false
  let loading: Promise<void> = Promise.resolve()
  const firstRefusal = createLogMemory(REFUSED_SOURCE_LOG_MS, MAX_REFUSED_SOURCES)
  let sourceless = new Set<string>() // ids of the portals already logged as having no source

  // ---- config ---------------------------------------------------------------

  function compile(cfg: BrokerConfig): Map<string, BrokerPortal> {
    const portals = new Map<string, BrokerPortal>()
    if (!cfg.enabled) return portals
    for (const p of Array.isArray(cfg.portals) ? cfg.portals : []) {
      if (!p || typeof p.id !== 'string' || !p.id || typeof p.publicKeyPem !== 'string') {
        log.error('[broker] a portal entry of the config is malformed, left out')
        continue
      }
      let publicKey: crypto.KeyObject
      try {
        publicKey = crypto.createPublicKey(p.publicKeyPem)
        if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 public key')
      } catch (e) {
        log.error(`[broker] portal ${p.id}: key refused (${messageOf(e)}), left out`)
        continue
      }
      const allowedCidrs = Array.isArray(p.allowedCidrs) ? p.allowedCidrs.filter((c) => typeof c === 'string') : []
      portals.set(p.id, { publicKey, allowedCidrs, matchesSource: buildSourceMatcher(allowedCidrs) })
    }
    return portals
  }

  /** The verifier refuses a portal without sources: said once, until its config changes. */
  function logSourceless() {
    const now = new Set([...state.portals].filter(([, p]) => p.allowedCidrs.length === 0).map(([id]) => id))
    for (const id of now) {
      if (!sourceless.has(id)) log.error(`[broker] portal ${id}: no source address declared, every request refused (portal_sources_missing)`)
    }
    sourceless = now
  }

  async function ensureServer(cfg: BrokerConfig) {
    if (!cfg.certPem || !cfg.keyPem) return
    const options: https.ServerOptions = { cert: cfg.certPem, key: cfg.keyPem, minVersion: 'TLSv1.2', handshakeTimeout }
    if (server) {
      if (state.fingerprint !== cfg.fingerprint) server.setSecureContext(options)
      return
    }
    const srv = https.createServer(options, onRequest)
    srv.requestTimeout = 30_000
    srv.headersTimeout = HANDSHAKE_TIMEOUT_MS
    srv.on('upgrade', (_req, socket) => refuseUpgrade(socket))
    // Without TLS no answer can leave, and the end of one is never written: the
    // clientError that Node raises for it too would keep the connection for good.
    srv.on('tlsClientError', (_e, socket) => socket.destroy())
    srv.on('clientError', (_e, socket) => { if (socket.writable) answerAndClose(socket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy() })
    srv.on('error', (e) => log.error('[broker] listener error:', messageOf(e)))
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(port, host, () => { srv.removeListener('error', reject); resolve() })
    })
    server = srv
    log.info(`[broker] listening on ${host}:${(srv.address() as net.AddressInfo).port}`)
  }

  async function doReload() {
    let cfg: BrokerConfig
    try {
      cfg = await getConfig()
    } catch (e) {
      log.error('[broker] config not loaded, keeping the previous one:', messageOf(e))
      return
    }
    if (!cfg || typeof cfg !== 'object') {
      log.error('[broker] config malformed, keeping the previous one')
      return
    }
    try {
      await ensureServer(cfg)
    } catch (e) {
      log.error('[broker] listener not started:', messageOf(e))
      return
    }
    state = { enabled: cfg.enabled === true, portals: compile(cfg), fingerprint: cfg.fingerprint ?? null }
    logSourceless()
  }

  function reload(): Promise<void> {
    loading = loading.then(doReload, doReload)
    return loading
  }

  // ---- HTTP -----------------------------------------------------------------

  function readBody(req: http.IncomingMessage, cap: number): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      let total = 0
      const onData = (c: Buffer) => {
        total += c.length
        if (total > cap) {
          req.removeListener('data', onData)
          resolve(null)
          return
        }
        chunks.push(c)
      }
      req.on('data', onData)
      req.on('end', () => { if (total <= cap) resolve(Buffer.concat(chunks)) })
      req.on('error', () => resolve(null))
    })
  }

  function verifyInput(req: http.IncomingMessage, path: string, body: Buffer): VerifyInput {
    return {
      authorization: req.headers.authorization,
      method: req.method,
      path,
      body,
      remoteAddress: req.socket.remoteAddress,
      portals: state.portals,
      replay,
      nowS: Math.floor(Date.now() / 1000),
    }
  }

  /** The caller only hears a code: the address to declare is in the log. */
  function logRefusedSource(portalId: string, remoteAddress: string | undefined) {
    const ip = normalizeIp(remoteAddress)
    if (!ip || !firstRefusal(`${portalId}\u0000${ip.addr}`, rateNow())) return
    log.warn(`[broker] portal ${portalId}: refused from ${ip.addr}, not one of its declared sources (source_refused)`)
  }

  /** verify() with the server-side fault mapped to a log line and null. */
  function verified(req: http.IncomingMessage, path: string, body: Buffer): VerifyResult | null {
    try {
      const r = verify(verifyInput(req, path, body))
      if (r.code === 'source_refused') logRefusedSource(r.portalId, req.socket.remoteAddress)
      return r
    } catch (e) {
      if (e instanceof BrokerConfigError) log.error('[broker] verification fault:', e.message)
      else log.error('[broker] verification error:', messageOf(e))
      return null
    }
  }

  /**
   * What Next may rely on: the verified claims, plus the portal's version
   * header (bookkeeping only, shown in the Portals tab). Next's middleware
   * drops every other x-pxc-* header, so the version travels in here.
   */
  function identityHeader(r: VerifiedRequest, versionHeader: string | string[] | undefined): string {
    const c = r.claims
    const version = typeof versionHeader === 'string' && versionHeader ? versionHeader.slice(0, 64) : null
    return Buffer.from(JSON.stringify({ portalId: r.portalId, usr: c.usr ?? null, ip: c.ip, ua: c.ua, version })).toString('base64url')
  }

  /** A fresh request carrying the already-read body, for Next to consume. */
  function forwardedRequest(req: http.IncomingMessage, path: string, body: Buffer, r: VerifiedRequest, token: string): http.IncomingMessage {
    const headers: http.IncomingHttpHeaders = {}
    for (const [k, v] of Object.entries(req.headers)) {
      const name = k.toLowerCase()
      if (name.startsWith('x-pxc-broker-') || name === 'authorization' || name === 'transfer-encoding' || name === 'content-length') continue
      headers[name] = v
    }
    headers['x-pxc-broker-token'] = token
    headers['x-pxc-broker-identity'] = identityHeader(r, req.headers['x-pxc-vdi-version'])
    headers['content-length'] = String(body.length)
    // Bound to a detached socket, not the portal's: destroying the request
    // (Next does when it does not read the body) must not cut the connection
    // the response still has to travel on.
    const fwd = new http.IncomingMessage(new net.Socket())
    fwd.method = req.method
    fwd.url = '/api' + path
    fwd.httpVersion = req.httpVersion
    fwd.headers = headers
    fwd.rawHeaders = Object.entries(headers).flat() as string[]
    fwd.complete = true
    fwd.push(body)
    fwd.push(null)
    return fwd
  }

  function failRequest(res: http.ServerResponse, e: unknown) {
    log.error('[broker] request error:', messageOf(e))
    if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' })
    else res.destroy()
  }

  async function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      const path = cleanBrokerPath(req.url)
      if (!path) return sendJson(res, 404, { error: 'not_found' })
      if (!HTTP_METHODS.has(req.method)) return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, POST, PUT' })

      const cap = path === RESOLVE_PATH ? MAX_RESOLVE_BODY : MAX_BODY
      const declared = req.headers['content-length']
      const tooBig = () => {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' })
        res.end('{"error":"payload_too_large"}')
        res.on('finish', () => req.socket.destroy())
      }
      if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > cap)) return tooBig()
      const body = await readBody(req, cap)
      if (body === null) return tooBig()

      const r = verified(req, path, body)
      if (r === null) return sendJson(res, 500, { error: 'internal_error' })
      if (!r.ok) return sendJson(res, 401, { error: r.code })

      const token = tokenOf()
      if (!token) {
        log.error('[broker] no internal token: VDI_BROKER_INTERNAL_TOKEN is unset')
        return sendJson(res, 500, { error: 'internal_error' })
      }
      // dispatch may be async (Next's handler): an unhandled rejection would
      // take the whole process down, consoles included.
      Promise.resolve()
        .then(() => dispatch(forwardedRequest(req, path, body, r, token), res))
        .catch((e) => failRequest(res, e))
    } catch (e) {
      failRequest(res, e)
    }
  }

  // ---- lifecycle ------------------------------------------------------------

  return {
    async start() {
      stopped = false
      await reload()
      if (refreshMs > 0) {
        timer = setInterval(() => { if (!stopped) reload() }, refreshMs)
        if (typeof timer.unref === 'function') timer.unref()
      }
    },
    async stop() {
      stopped = true
      if (timer) clearInterval(timer)
      timer = null
      const srv = server
      server = null
      if (!srv) return
      await new Promise<void>((resolve) => {
        srv.closeIdleConnections()
        srv.close(() => resolve())
        setTimeout(() => { srv.closeAllConnections(); resolve() }, 3000).unref()
      })
    },
    reload,
    /** The bound address (tests use port 0), null before the first config with a certificate. */
    address() {
      return server ? server.address() : null
    },
  }
}

// ---- standalone (development) ---------------------------------------------------

/** Shared with src/lib/vdi/broker/internalToken.ts: keep the two in sync. */
export function derivedInternalToken(appSecret: string): string {
  return crypto.createHash('sha256').update('pxc-vdi-broker-internal:' + appSecret).digest('base64url')
}

/**
 * Calls to Next carry a timeout: a hung call would otherwise hold the reload
 * chain (revocations and new portals stop applying) until undici gives up,
 * minutes later.
 */
const INTERNAL_CALL_TIMEOUT_MS = 10_000

export function internalApi(appPort: number, appSecret: string, { timeoutMs = INTERNAL_CALL_TIMEOUT_MS }: { timeoutMs?: number } = {}) {
  const base = `http://localhost:${appPort}`
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Internal-Caller': 'proxcenter-ws-proxy', ...(appSecret ? { 'X-Internal-Secret': appSecret } : {}) }
  return {
    async getConfig(): Promise<BrokerConfig> {
      const r = await fetch(`${base}/api/internal/vdi/broker-config`, { headers, signal: AbortSignal.timeout(timeoutMs) })
      if (!r.ok) throw new Error(`broker-config answered ${r.status}`)
      return await r.json() as BrokerConfig
    },
    /** Relays to the Next app over loopback HTTP (development, where Next is another process). */
    dispatch(req: http.IncomingMessage, res: http.ServerResponse) {
      const out = http.request({ host: 'localhost', port: appPort, method: req.method, path: req.url, headers: req.headers }, (back) => {
        res.writeHead(back.statusCode || 502, back.headers)
        back.pipe(res)
      })
      out.on('error', () => { if (!res.headersSent) sendJson(res, 502, { error: 'bad_gateway' }); else res.destroy() })
      req.pipe(out)
    },
  }
}

if (import.meta.main) {
  try {
    const nextEnv = createRequire(import.meta.url)('@next/env') as typeof import('@next/env')
    nextEnv.loadEnvConfig(import.meta.dirname)
  } catch { /* @next/env is optional here: the environment may already be set */ }
  const port = Number.parseInt(process.env.VDI_BROKER_PORT ?? '', 10)
  if (!port) {
    console.info('[broker] VDI_BROKER_PORT is not set, the broker listener stays off')
    process.exit(0)
  }
  const appSecret = process.env.APP_SECRET || ''
  if (!process.env.VDI_BROKER_INTERNAL_TOKEN) process.env.VDI_BROKER_INTERNAL_TOKEN = derivedInternalToken(appSecret)
  const api = internalApi(Number.parseInt(process.env.PORT ?? '', 10) || 3000, appSecret)
  const listener = createBrokerListener({
    port,
    getConfig: api.getConfig,
    dispatch: api.dispatch,
  })
  listener.start().catch((e) => { console.error('[broker] fatal:', e); process.exit(1) })
  const quit = () => listener.stop().finally(() => process.exit(0))
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
}
