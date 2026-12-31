/**
 * Verification of the signed requests a VDI portal sends to the broker
 * (compact JWS, EdDSA/Ed25519). Pure: no I/O, node:crypto and node:net only,
 * and it never throws on attacker input (every failure maps to a code).
 *
 * Contract: contract/broker-v1.schema.json (JwsHeader, JwsClaims) of the portal.
 */

import crypto from 'node:crypto'
import net from 'node:net'

export interface PeerAddress { addr: string; family: 'ipv4' | 'ipv6' }

/** Whether a peer address is inside the sources a portal declares. */
export type SourceMatcher = (remote: string | undefined) => boolean

/** The claims of a request, once checked. */
export interface BrokerClaims {
  iss: string
  aud: string
  iat: number
  exp: number
  jti: string
  htm: string
  htu: string
  bh: string
  ip: string
  ua: string
  usr?: { realm: string; sub: string; session?: string }
}

/** A portal as the verifier knows it. */
export interface BrokerPortal {
  publicKey: crypto.KeyObject
  allowedCidrs: string[]
  /** `allowedCidrs` compiled by buildSourceMatcher, if they are. */
  matchesSource?: SourceMatcher
}

export interface ReplayCache {
  seen(portalId: string, jti: string, expS: number, nowMs?: number): boolean
  readonly size: number
}

export interface VerifyInput {
  authorization: string | undefined
  method: string | undefined
  path: string
  body: Uint8Array
  remoteAddress: string | undefined
  portals: Map<string, BrokerPortal>
  replay: Pick<ReplayCache, 'seen'>
  nowS: number
}

type RefusalCode =
  | 'no_token' | 'bad_token' | 'unknown_portal' | 'portal_sources_missing' | 'bad_signature' | 'bad_audience'
  | 'clock_skew' | 'expired' | 'binding_mismatch' | 'replay'

export interface VerifiedRequest { ok: true; code?: undefined; portalId: string; claims: BrokerClaims }

export type VerifyResult =
  | VerifiedRequest
  | { ok: false; code: RefusalCode }
  | { ok: false; code: 'source_refused'; portalId: string }

type JsonObject = Record<string, unknown>

const SCHEME = 'PxcVdi'
const AUDIENCE = 'proxcenter-broker'
const TYP = 'pxc-vdi+jwt'
const MAX_TOKEN_BYTES = 8192
const MAX_LIFETIME_S = 30
const SKEW_S = 5
const MAX_JTI = 64
const MAX_UA = 512
const MAX_IP = 64
const MAX_ID = 128
const MAX_REPLAY_ENTRIES = 100000

const B64URL = /^[A-Za-z0-9_-]+$/
const HEADER_KEYS = ['alg', 'kid', 'typ']
const CLAIM_KEYS = ['iss', 'aud', 'iat', 'exp', 'jti', 'htm', 'htu', 'bh', 'ip', 'ua', 'usr']

const fail = <C extends RefusalCode | 'source_refused'>(code: C) => ({ ok: false as const, code })
const isObj = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v)
const isInt = (v: unknown): v is number => Number.isSafeInteger(v)
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length >= 1 && v.length <= max

/** `PxcVdi <jws>` -> { token } | { code: 'no_token' | 'bad_token' }. */
export function parseAuthorization(h: unknown): { token: string; code?: undefined } | { code: 'no_token' | 'bad_token' } {
  if (h === undefined || h === null || h === '') return { code: 'no_token' }
  if (typeof h !== 'string') return { code: 'bad_token' }
  // Reject oversize before any regex or decoding work.
  if (h.length > MAX_TOKEN_BYTES + SCHEME.length + 1) return { code: 'bad_token' }
  if (!h.startsWith(SCHEME + ' ')) return { code: 'bad_token' }
  const token = h.slice(SCHEME.length + 1)
  const parts = token.split('.')
  if (parts.length !== 3 || !parts.every((p) => p.length > 0 && B64URL.test(p))) return { code: 'bad_token' }
  return { token }
}

function decodeJson(part: string): JsonObject | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return isObj(v) ? v : null
  } catch {
    return null
  }
}

function onlyKeys(o: JsonObject, allowed: string[]): boolean {
  return Object.keys(o).every((k) => allowed.includes(k))
}

// ---- source address -------------------------------------------------------

export function normalizeIp(ip: unknown): PeerAddress | null {
  if (typeof ip !== 'string') return null
  let s = ip.trim()
  const zone = s.indexOf('%')
  if (zone >= 0) s = s.slice(0, zone)
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s)
  if (m) s = m[1]
  const family = net.isIP(s)
  return family ? { addr: s, family: family === 4 ? 'ipv4' : 'ipv6' } : null
}

/**
 * Compiles a portal's allowed sources once (one BlockList per address family);
 * the returned function answers whether a peer address is inside any of them.
 * An invalid entry never matches. Listeners call this at config load.
 */
export function buildSourceMatcher(cidrs: string[]): SourceMatcher {
  const lists = { ipv4: new net.BlockList(), ipv6: new net.BlockList() }
  for (const c of Array.isArray(cidrs) ? cidrs : []) {
    if (typeof c !== 'string') continue
    const [base, bits] = c.trim().split('/')
    const b = normalizeIp(base)
    if (!b) continue
    const max = b.family === 'ipv4' ? 32 : 128
    let prefix = max
    if (bits !== undefined) {
      if (!/^\d{1,3}$/.test(bits)) continue
      prefix = Number(bits)
      if (prefix > max) continue
    }
    lists[b.family].addSubnet(b.addr, prefix, b.family)
  }
  return (remote) => {
    const ip = normalizeIp(remote)
    return !!ip && lists[ip.family].check(ip.addr, ip.family)
  }
}

function inCidrs(remote: string | undefined, cidrs: string[]): boolean {
  return buildSourceMatcher(cidrs)(remote)
}

// ---- replay cache -----------------------------------------------------------

/**
 * Per-portal jti cache. An entry lives until the token's exp plus ttlMs.
 * `seen` returns true when (portalId, jti) was already recorded, else records
 * it and returns false. Expired entries are purged on write; at the cap the
 * cache refuses (returns true) rather than forgetting a live jti.
 */
export function createReplayCache(ttlMs: number): ReplayCache {
  const entries = new Map<string, number>() // key -> expiry in ms
  return {
    seen(portalId, jti, expS, nowMs = Date.now()) {
      const key = portalId + '\u0000' + jti
      const cur = entries.get(key)
      if (cur !== undefined && cur > nowMs) return true
      entries.delete(key)
      if (entries.size >= MAX_REPLAY_ENTRIES) {
        for (const [k, until] of entries) if (until <= nowMs) entries.delete(k)
        if (entries.size >= MAX_REPLAY_ENTRIES) return true
      } else {
        // Cheap purge: drop expired entries at the front of insertion order.
        for (const [k, until] of entries) {
          if (until > nowMs) break
          entries.delete(k)
        }
      }
      entries.set(key, expS * 1000 + ttlMs)
      return false
    },
    get size() {
      return entries.size
    },
  }
}

// ---- verification -------------------------------------------------------------

function checkClaims(c: unknown, kid: string): c is BrokerClaims {
  if (!isObj(c) || !onlyKeys(c, CLAIM_KEYS)) return false
  if (!isStr(c.iss, MAX_ID) || c.iss !== kid) return false
  if (!isInt(c.iat) || !isInt(c.exp) || c.iat < 0) return false
  if (typeof c.jti !== 'string' || c.jti.length < 1 || c.jti.length > MAX_JTI || !B64URL.test(c.jti)) return false
  if (typeof c.htm !== 'string' || c.htm !== c.htm.toUpperCase() || c.htm.length === 0 || c.htm.length > 16) return false
  if (typeof c.htu !== 'string' || !c.htu.startsWith('/') || /[?#]/.test(c.htu)) return false
  if (typeof c.bh !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(c.bh)) return false
  if (typeof c.ip !== 'string' || c.ip.length > MAX_IP) return false
  if (typeof c.ua !== 'string' || c.ua.length > MAX_UA) return false
  if (typeof c.aud !== 'string') return false
  if (c.usr !== undefined) {
    if (!isObj(c.usr) || !onlyKeys(c.usr, ['realm', 'sub', 'session'])) return false
    if (typeof c.usr.realm !== 'string' || !c.usr.realm || typeof c.usr.sub !== 'string' || !c.usr.sub) return false
    if (c.usr.session !== undefined && (typeof c.usr.session !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(c.usr.session))) return false
  }
  return true
}

/** A fault of the caller (wrong input type, missing cache, unusable key), never of the request. */
export class BrokerConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BrokerConfigError'
  }
}

/**
 * Attacker input always maps to a result code and never throws. A server-side
 * fault (programming or configuration error) throws BrokerConfigError, so the
 * listener can log it and answer 500 instead of reporting a forged request.
 */
export function verifyBrokerRequest(input: VerifyInput): VerifyResult {
  try {
    return verify(input)
  } catch (e) {
    if (e instanceof BrokerConfigError) throw e
    return fail('bad_token')
  }
}

function requireConfig(input: VerifyInput) {
  if (!input || typeof input !== 'object') throw new BrokerConfigError('broker verify: input missing')
  if (!(input.portals instanceof Map)) throw new BrokerConfigError('broker verify: portals must be a Map')
  if (!input.replay || typeof input.replay.seen !== 'function') throw new BrokerConfigError('broker verify: replay cache missing')
  if (!Number.isFinite(input.nowS)) throw new BrokerConfigError('broker verify: nowS must be a finite number')
  if (typeof input.method !== 'string' || typeof input.path !== 'string') throw new BrokerConfigError('broker verify: method and path must be strings')
  if (!Buffer.isBuffer(input.body) && !(input.body instanceof Uint8Array)) throw new BrokerConfigError('broker verify: body must be a Buffer or Uint8Array')
}

function requireKey(key: crypto.KeyObject, portalId: string) {
  if (!key || typeof key !== 'object' || key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
    throw new BrokerConfigError('broker verify: portal ' + portalId + ' has no usable Ed25519 public key')
  }
}

function verify(input: VerifyInput): VerifyResult {
  requireConfig(input)
  const parsed = parseAuthorization(input.authorization)
  if (parsed.code) return fail(parsed.code)
  const [h64, p64, s64] = parsed.token.split('.')

  const header = decodeJson(h64)
  if (!header || !onlyKeys(header, HEADER_KEYS)) return fail('bad_token')
  if (header.alg !== 'EdDSA' || header.typ !== TYP || !isStr(header.kid, MAX_ID)) return fail('bad_token')

  const portal = input.portals.get(header.kid)
  if (!portal) return fail('unknown_portal')

  // No declared source is no source at all, never any source.
  const cidrs = Array.isArray(portal.allowedCidrs) ? portal.allowedCidrs : []
  if (cidrs.length === 0) return fail('portal_sources_missing')
  // A listener precompiles the sources at config load (matchesSource); the
  // plain list is compiled on the spot otherwise.
  const allowed = typeof portal.matchesSource === 'function' ? portal.matchesSource(input.remoteAddress) : inCidrs(input.remoteAddress, cidrs)
  // The id is named for the listener's log, not for the caller: nothing is proven yet.
  if (!allowed) return { ...fail('source_refused'), portalId: header.kid }

  const sig = Buffer.from(s64, 'base64url')
  if (sig.length !== 64) return fail('bad_signature')
  requireKey(portal.publicKey, header.kid)
  const good = crypto.verify(null, Buffer.from(h64 + '.' + p64, 'ascii'), portal.publicKey, sig)
  if (!good) return fail('bad_signature')

  const claims = decodeJson(p64)
  if (!claims || !checkClaims(claims, header.kid)) {
    // aud is checked on its own so a portal pointing at the wrong broker is told so.
    if (claims && isObj(claims) && typeof claims.aud === 'string' && claims.aud !== AUDIENCE) return fail('bad_audience')
    return fail('bad_token')
  }
  if (claims.aud !== AUDIENCE) return fail('bad_audience')
  if (claims.exp <= claims.iat || claims.exp - claims.iat > MAX_LIFETIME_S) return fail('bad_token')

  const nowS = input.nowS
  if (claims.iat > nowS + SKEW_S) return fail('clock_skew')
  if (nowS > claims.exp) return fail('expired')

  const method = typeof input.method === 'string' ? input.method.toUpperCase() : ''
  const path = typeof input.path === 'string' ? input.path.split(/[?#]/)[0] : ''
  const bh = crypto.createHash('sha256').update(input.body).digest('base64url')
  if (claims.htm !== method || claims.htu !== path || claims.bh !== bh) return fail('binding_mismatch')

  // Last, so a refused request does not burn the jti.
  if (input.replay.seen(header.kid, claims.jti, claims.exp, nowS * 1000)) return fail('replay')

  return { ok: true, portalId: header.kid, claims }
}
