#!/usr/bin/env node
'use strict'

/**
 * Broker listener (roadmap#285): the separate HTTPS port through which VDI
 * portals reach ProxCenter's /broker/v1 API.
 *
 * It authenticates and does not authorize: each request must carry a compact
 * JWS signed by a paired portal (see broker/verify.js). A verified HTTP request
 * is rewritten to /api/broker/v1/... and handed to Next with the verified
 * identity in x-pxc-broker-identity and the per-boot secret in
 * x-pxc-broker-token; the routes decide. A verified console upgrade is handed
 * to the ws-proxy handler. WebSockets never pass through a Next route, so the
 * listener carries their guard itself: licence, user, rate, ownership.
 *
 * Run by start.js in production (same process as Next) and as
 * `node broker-listener.js` in development (own process, talking to Next on
 * localhost). Only node:crypto, node:http(s) and ws.
 */

const crypto = require('node:crypto')
const http = require('node:http')
const net = require('node:net')
const https = require('node:https')

const { buildSourceMatcher, BrokerConfigError, createReplayCache, normalizeIp, verifyBrokerRequest } = require('./broker/verify')

const MAX_BODY = 64 * 1024
const MAX_RESOLVE_BODY = 320 * 1024
const RESOLVE_PATH = '/broker/v1/me/resolve'
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT'])
const WS_OPENS_PER_MINUTE = 60
const DEFAULT_WS_MAX_PAYLOAD = 1024 * 1024
const DEFAULT_REFRESH_MS = 30_000
const REPLAY_TTL_MS = 60_000
const REFUSED_SOURCE_LOG_MS = 10 * 60_000
const MAX_REFUSED_SOURCES = 1000

const SEGMENT = /^[A-Za-z0-9._~-]+$/
const WS_PATH = /^\/broker\/v1\/ws\/(console|spice)\/([A-Za-z0-9_-]{1,128})$/

/**
 * The part of a request target before any query, when it is a plain
 * /broker/v1/ path (no encoded bytes, no dot segments, no empty segments);
 * null otherwise. A path this strict can only be what a portal signed.
 */
function cleanBrokerPath(url) {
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

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers })
  res.end(text)
}

function refuseUpgrade(socket, status, reason, body, headers = {}) {
  const text = JSON.stringify(body)
  const lines = [
    `HTTP/1.1 ${status} ${reason}`,
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(text)}`,
    'Connection: close',
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    '',
    text,
  ]
  socket.end(lines.join('\r\n'))
}

/**
 * Says whether `key` is to be logged at `now` (ms): once per period. At most
 * `max` keys are remembered, and nothing new is logged while they all stand,
 * so whoever makes up keys fills neither the memory nor the log.
 */
function createLogMemory(periodMs, max) {
  const logged = new Map() // key -> when it was logged (ms), the oldest first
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

function pemHash(pem) {
  return crypto.createHash('sha256').update(String(pem)).digest('hex')
}

/**
 * deps: { port, getConfig, dispatch, handleWs, refreshMs?, host? (default VDI_BROKER_HOST, else 127.0.0.1), checkOwner?,
 *         internalToken?, maxPayload?, verify?, rateNow?, log? }
 *
 * checkOwner({ kind, id, usr, portalId }) -> Promise<boolean>: does the VDI
 * session behind console `id` belong to the VdiUser `usr`, opened through a
 * portal that still serves its realm? Without it, every console is refused
 * (fail closed).
 */
function createBrokerListener(deps) {
  const {
    port,
    getConfig,
    dispatch,
    handleWs,
    refreshMs = DEFAULT_REFRESH_MS,
    // Loopback unless VDI_BROKER_HOST says otherwise: exposing the listener
    // is a deliberate choice of the admin (start.js and the standalone entry
    // both go through here).
    host = process.env.VDI_BROKER_HOST || '127.0.0.1',
    checkOwner = async () => false,
    verify = verifyBrokerRequest,
    rateNow = Date.now,
    log = console,
  } = deps
  const maxPayload = deps.maxPayload || DEFAULT_WS_MAX_PAYLOAD
  const tokenOf = () => (deps.internalToken !== undefined ? deps.internalToken : process.env.VDI_BROKER_INTERNAL_TOKEN || '')

  const replay = createReplayCache(REPLAY_TTL_MS)
  let state = { enabled: false, licensed: false, portals: new Map(), fingerprint: null }
  let server = null
  let wss = null
  let timer = null
  let stopped = false
  let loading = Promise.resolve()
  const sockets = new Map() // portalId -> Set<{ ws, keyHash }>
  const opens = new Map() // `${portalId}\0${realm}\0${sub}` -> timestamps (ms)
  const firstRefusal = createLogMemory(REFUSED_SOURCE_LOG_MS, MAX_REFUSED_SOURCES)
  let sourceless = new Set() // ids of the portals already logged as having no source

  // ---- config ---------------------------------------------------------------

  function compile(cfg) {
    const portals = new Map()
    if (!cfg.enabled) return portals
    for (const p of Array.isArray(cfg.portals) ? cfg.portals : []) {
      if (!p || typeof p.id !== 'string' || !p.id || typeof p.publicKeyPem !== 'string') {
        log.error('[broker] a portal entry of the config is malformed, left out')
        continue
      }
      let publicKey
      try {
        publicKey = crypto.createPublicKey(p.publicKeyPem)
        if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 public key')
      } catch (e) {
        log.error(`[broker] portal ${p.id}: key refused (${e && e.message ? e.message : e}), left out`)
        continue
      }
      const allowedCidrs = Array.isArray(p.allowedCidrs) ? p.allowedCidrs.filter((c) => typeof c === 'string') : []
      portals.set(p.id, { publicKey, allowedCidrs, matchesSource: buildSourceMatcher(allowedCidrs), keyHash: pemHash(p.publicKeyPem) })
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

  function enforceOpenSockets() {
    for (const [portalId, set] of sockets) {
      const portal = state.portals.get(portalId)
      for (const entry of [...set]) {
        if (!portal || portal.keyHash !== entry.keyHash) closeSocket(entry.ws, 4401, 'portal revoked')
        else if (!state.licensed) closeSocket(entry.ws, 4403, 'feature required')
      }
    }
  }

  function closeSocket(ws, code, reason) {
    try {
      ws.close(code, reason)
    } catch {
      try { ws.terminate() } catch { /* already gone */ }
    }
  }

  async function ensureServer(cfg) {
    if (!cfg.certPem || !cfg.keyPem) return
    const options = { cert: cfg.certPem, key: cfg.keyPem, minVersion: 'TLSv1.2' }
    if (server) {
      if (state.fingerprint !== cfg.fingerprint) server.setSecureContext(options)
      return
    }
    const srv = https.createServer(options, onRequest)
    srv.requestTimeout = 30_000
    srv.headersTimeout = 15_000
    srv.on('upgrade', (req, socket, head) => { onUpgrade(req, socket, head).catch((e) => { log.error('[broker] upgrade error:', e && e.message ? e.message : e); socket.destroy() }) })
    srv.on('clientError', (_e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy() })
    srv.on('error', (e) => log.error('[broker] listener error:', e && e.message ? e.message : e))
    await new Promise((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(port, host, () => { srv.removeListener('error', reject); resolve() })
    })
    const { WebSocketServer } = require('ws')
    wss = new WebSocketServer({ noServer: true, maxPayload })
    server = srv
    log.info(`[broker] listening on ${host}:${srv.address().port}`)
  }

  async function doReload() {
    let cfg
    try {
      cfg = await getConfig()
    } catch (e) {
      log.error('[broker] config not loaded, keeping the previous one:', e && e.message ? e.message : e)
      return
    }
    if (!cfg || typeof cfg !== 'object') {
      log.error('[broker] config malformed, keeping the previous one')
      return
    }
    try {
      await ensureServer(cfg)
    } catch (e) {
      log.error('[broker] listener not started:', e && e.message ? e.message : e)
      return
    }
    state = { enabled: cfg.enabled === true, licensed: cfg.licensed === true, portals: compile(cfg), fingerprint: cfg.fingerprint ?? null }
    logSourceless()
    enforceOpenSockets()
  }

  function reload() {
    loading = loading.then(doReload, doReload)
    return loading
  }

  // ---- HTTP -----------------------------------------------------------------

  function readBody(req, cap) {
    return new Promise((resolve) => {
      const chunks = []
      let total = 0
      const onData = (c) => {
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

  function verifyInput(req, path, body) {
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
  function logRefusedSource(portalId, remoteAddress) {
    const ip = normalizeIp(remoteAddress)
    if (!ip || !firstRefusal(`${portalId}\u0000${ip.addr}`, rateNow())) return
    log.warn(`[broker] portal ${portalId}: refused from ${ip.addr}, not one of its declared sources (source_refused)`)
  }

  /** verify() with the server-side fault mapped to a log line and null. */
  function verified(req, path, body) {
    try {
      const r = verify(verifyInput(req, path, body))
      if (r.code === 'source_refused') logRefusedSource(r.portalId, req.socket.remoteAddress)
      return r
    } catch (e) {
      if (e instanceof BrokerConfigError) log.error('[broker] verification fault:', e.message)
      else log.error('[broker] verification error:', e && e.message ? e.message : e)
      return null
    }
  }

  /**
   * What Next may rely on: the verified claims, plus the portal's version
   * header (bookkeeping only, shown in the Portals tab). Next's middleware
   * drops every other x-pxc-* header, so the version travels in here.
   */
  function identityHeader(r, versionHeader) {
    const c = r.claims
    const version = typeof versionHeader === 'string' && versionHeader ? versionHeader.slice(0, 64) : null
    return Buffer.from(JSON.stringify({ portalId: r.portalId, usr: c.usr ?? null, ip: c.ip, ua: c.ua, version })).toString('base64url')
  }

  /** A fresh request carrying the already-read body, for Next to consume. */
  function forwardedRequest(req, path, body, r, token) {
    const headers = {}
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
    fwd.rawHeaders = Object.entries(headers).flat()
    fwd.complete = true
    fwd.push(body)
    fwd.push(null)
    return fwd
  }

  function failRequest(res, e) {
    log.error('[broker] request error:', e && e.message ? e.message : e)
    if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' })
    else res.destroy()
  }

  async function onRequest(req, res) {
    try {
      const path = cleanBrokerPath(req.url)
      if (!path || path.startsWith('/broker/v1/ws/')) return sendJson(res, 404, { error: 'not_found' })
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

  // ---- WebSocket ------------------------------------------------------------

  /** Records an opening; returns the seconds to wait when the user is over the limit, else 0. */
  function admitOpen(portalId, usr) {
    const now = rateNow()
    const key = `${portalId}\u0000${usr.realm}\u0000${usr.sub}`
    const recent = (opens.get(key) || []).filter((t) => now - t < 60_000)
    if (recent.length >= WS_OPENS_PER_MINUTE) {
      opens.set(key, recent)
      return Math.max(1, Math.ceil((recent[0] + 60_000 - now) / 1000))
    }
    recent.push(now)
    opens.set(key, recent)
    if (opens.size > 10_000) {
      for (const [k, v] of opens) if (v.every((t) => now - t >= 60_000)) opens.delete(k)
    }
    return 0
  }

  function track(portalId, ws, keyHash) {
    let set = sockets.get(portalId)
    if (!set) sockets.set(portalId, (set = new Set()))
    const entry = { ws, keyHash }
    set.add(entry)
    ws.on('close', () => {
      set.delete(entry)
      if (set.size === 0 && sockets.get(portalId) === set) sockets.delete(portalId)
    })
  }

  async function onUpgrade(req, socket, head) {
    socket.on('error', () => {})
    const path = cleanBrokerPath(req.url)
    const m = path && WS_PATH.exec(path)
    if (!m) return refuseUpgrade(socket, 404, 'Not Found', { error: 'not_found' })
    if (req.method !== 'GET') return refuseUpgrade(socket, 405, 'Method Not Allowed', { error: 'method_not_allowed' }, { Allow: 'GET' })
    const [, kind, id] = m

    const r = verified(req, path, Buffer.alloc(0))
    if (r === null) return refuseUpgrade(socket, 500, 'Internal Server Error', { error: 'internal_error' })
    if (!r.ok) return refuseUpgrade(socket, 401, 'Unauthorized', { error: r.code })
    if (!state.licensed) return refuseUpgrade(socket, 403, 'Forbidden', { error: 'feature_required' })
    const usr = r.claims.usr
    if (!usr) return refuseUpgrade(socket, 401, 'Unauthorized', { error: 'usr_required' })
    const wait = admitOpen(r.portalId, usr)
    if (wait > 0) return refuseUpgrade(socket, 429, 'Too Many Requests', { error: 'rate_limited' }, { 'Retry-After': wait })

    const keyHash = state.portals.get(r.portalId).keyHash
    let owned = false
    try {
      owned = (await checkOwner({ kind, id, usr: { realm: usr.realm, sub: usr.sub }, portalId: r.portalId })) === true
    } catch (e) {
      log.error('[broker] ownership check failed:', e && e.message ? e.message : e)
    }
    if (socket.destroyed || !wss) return

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {})
      const portal = state.portals.get(r.portalId)
      if (!portal || portal.keyHash !== keyHash) return closeSocket(ws, 4401, 'portal revoked')
      if (!state.licensed) return closeSocket(ws, 4403, 'feature required')
      if (!owned) return closeSocket(ws, 4403, 'forbidden')
      track(r.portalId, ws, keyHash)
      req.url = `/ws/${kind}/${id}`
      try {
        const p = handleWs(ws, req)
        if (p && typeof p.catch === 'function') p.catch((e) => { log.error('[broker] ws handler error:', e && e.message ? e.message : e); closeSocket(ws, 1011, 'error') })
      } catch (e) {
        log.error('[broker] ws handler error:', e && e.message ? e.message : e)
        closeSocket(ws, 1011, 'error')
      }
    })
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
      for (const set of sockets.values()) for (const e of set) closeSocket(e.ws, 1001, 'shutting down')
      const srv = server
      server = null
      if (!srv) return
      await new Promise((resolve) => {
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
function derivedInternalToken(appSecret) {
  return crypto.createHash('sha256').update('pxc-vdi-broker-internal:' + appSecret).digest('base64url')
}

/**
 * Calls to Next carry a timeout: a hung call would otherwise hold the reload
 * chain (revocations, licence loss and new portals stop applying) or an
 * upgrade socket until undici gives up, minutes later.
 */
const INTERNAL_CALL_TIMEOUT_MS = 10_000

function internalApi(appPort, appSecret, { timeoutMs = INTERNAL_CALL_TIMEOUT_MS } = {}) {
  const base = `http://localhost:${appPort}`
  const headers = { 'Content-Type': 'application/json', 'X-Internal-Caller': 'proxcenter-ws-proxy', ...(appSecret ? { 'X-Internal-Secret': appSecret } : {}) }
  return {
    async getConfig() {
      const r = await fetch(`${base}/api/internal/vdi/broker-config`, { headers, signal: AbortSignal.timeout(timeoutMs) })
      if (!r.ok) throw new Error(`broker-config answered ${r.status}`)
      return r.json()
    },
    async checkOwner({ kind, id, usr, portalId }) {
      const r = await fetch(`${base}/api/internal/vdi/console-owner`, { method: 'POST', headers, body: JSON.stringify({ kind, sessionId: id, realm: usr.realm, sub: usr.sub, portalId }), signal: AbortSignal.timeout(timeoutMs) })
      if (!r.ok) return false
      return (await r.json()).owned === true
    },
    /** Relays to the Next app over loopback HTTP (development, where Next is another process). */
    dispatch(req, res) {
      const out = http.request({ host: 'localhost', port: appPort, method: req.method, path: req.url, headers: req.headers }, (back) => {
        res.writeHead(back.statusCode || 502, back.headers)
        back.pipe(res)
      })
      out.on('error', () => { if (!res.headersSent) sendJson(res, 502, { error: 'bad_gateway' }); else res.destroy() })
      req.pipe(out)
    },
  }
}

if (require.main === module) {
  try {
    require('@next/env').loadEnvConfig(__dirname)
  } catch { /* @next/env is optional here: the environment may already be set */ }
  const port = Number.parseInt(process.env.VDI_BROKER_PORT, 10)
  if (!port) {
    console.info('[broker] VDI_BROKER_PORT is not set, the broker listener stays off')
    process.exit(0)
  }
  const appSecret = process.env.APP_SECRET || ''
  if (!process.env.VDI_BROKER_INTERNAL_TOKEN) process.env.VDI_BROKER_INTERNAL_TOKEN = derivedInternalToken(appSecret)
  const api = internalApi(Number.parseInt(process.env.PORT, 10) || 3000, appSecret)
  const { handleWsConnection, WS_MAX_PAYLOAD_BYTES } = require('./ws-proxy')
  const listener = createBrokerListener({
    port,
    getConfig: api.getConfig,
    dispatch: api.dispatch,
    handleWs: handleWsConnection,
    checkOwner: api.checkOwner,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
  })
  listener.start().catch((e) => { console.error('[broker] fatal:', e); process.exit(1) })
  const quit = () => listener.stop().finally(() => process.exit(0))
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
}

module.exports = { createBrokerListener, createLogMemory, internalApi, derivedInternalToken, cleanBrokerPath }
