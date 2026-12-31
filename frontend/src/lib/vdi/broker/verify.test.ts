/**
 * roadmap#285: verification of the signed requests a VDI portal sends to the
 * broker. Compact JWS, Ed25519, bound to method, path and body.
 */
import { createHash, createPublicKey, generateKeyPairSync, sign as edSign } from 'node:crypto'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { BrokerConfigError, verifyBrokerRequest, createReplayCache, parseAuthorization } = require('../../../../broker-verify.mts')

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url')
const NOW = 1796292000
const KP = generateKeyPairSync('ed25519')
const OTHER = generateKeyPairSync('ed25519')
const BODY = Buffer.from('{"a":1}')

const bh = (body: Buffer) => b64(createHash('sha256').update(body).digest())

function token(opts: { hdr?: string; claims?: Record<string, unknown>; key?: any } = {}) {
  const hdr = opts.hdr ?? '{"alg":"EdDSA","kid":"portal-1","typ":"pxc-vdi+jwt"}'
  const claims = {
    iss: 'portal-1', aud: 'proxcenter-broker', iat: NOW, exp: NOW + 30, jti: b64(Buffer.from(String(Math.random()))),
    htm: 'POST', htu: '/broker/v1/me/resolve', bh: bh(BODY), ip: '203.0.113.7', ua: 'UA',
    usr: { realm: 'r1', sub: 's1' }, ...opts.claims,
  }
  const si = b64(hdr) + '.' + b64(JSON.stringify(claims))
  return si + '.' + b64(edSign(null, Buffer.from(si), (opts.key ?? KP).privateKey))
}

function input(over: Record<string, unknown> = {}, tok: string = token()) {
  return {
    authorization: 'PxcVdi ' + tok, method: 'POST', path: '/broker/v1/me/resolve', body: BODY,
    remoteAddress: '10.0.0.5',
    portals: new Map([['portal-1', { publicKey: KP.publicKey, allowedCidrs: ['10.0.0.0/8'] }]]),
    replay: createReplayCache(60_000), nowS: NOW, ...over,
  }
}
const code = (r: any) => (r.ok ? 'ok' : r.code)

describe('verifyBrokerRequest', () => {
  it('accepts a valid token and returns the claims', () => {
    const r: any = verifyBrokerRequest(input())
    expect(r.ok).toBe(true)
    expect(r.portalId).toBe('portal-1')
    expect(r.claims.usr).toEqual({ realm: 'r1', sub: 's1' })
    expect(r.claims.ip).toBe('203.0.113.7')
  })

  it('maps missing and malformed Authorization headers', () => {
    expect(code(verifyBrokerRequest(input({ authorization: undefined })))).toBe('no_token')
    expect(code(verifyBrokerRequest(input({ authorization: '' })))).toBe('no_token')
    for (const a of ['Bearer x.y.z', 'PxcVdi', 'PxcVdi a.b', 'PxcVdi a.b.c.d', 'PxcVdi a.b.c!', 'pxcvdi a.b.c', 'PxcVdi  a.b.c']) {
      expect(code(verifyBrokerRequest(input({ authorization: a })))).toBe('bad_token')
    }
    expect(parseAuthorization('PxcVdi a.b.c')).toEqual({ token: 'a.b.c' })
  })

  it('never throws on garbage', () => {
    const junk = [b64('not json') + '.' + b64('{}') + '.' + b64('x'), b64('[]') + '.' + b64('[]') + '.' + b64('x'),
      b64('null') + '.' + b64('null') + '.AA', '..', 'a..c']
    for (const j of junk) expect(code(verifyBrokerRequest(input({}, j)))).toBe('bad_token')
  })

  it('rejects a 16 KiB token', () => {
    const r = verifyBrokerRequest(input({}, token({ claims: { ua: 'x'.repeat(16 * 1024) } })))
    expect(code(r)).toBe('bad_token')
  })

  it('rejects an unknown kid', () => {
    const t = token({ hdr: '{"alg":"EdDSA","kid":"nope","typ":"pxc-vdi+jwt"}' })
    expect(code(verifyBrokerRequest(input({}, t)))).toBe('unknown_portal')
  })

  it('rejects a signature from another key', () => {
    expect(code(verifyBrokerRequest(input({}, token({ key: OTHER }))))).toBe('bad_signature')
  })

  it('rejects a wrong audience', () => {
    expect(code(verifyBrokerRequest(input({}, token({ claims: { aud: 'other' } }))))).toBe('bad_audience')
  })

  it('rejects iss different from kid', () => {
    expect(code(verifyBrokerRequest(input({}, token({ claims: { iss: 'portal-2' } }))))).toBe('bad_token')
  })

  it('rejects a lifetime over 30 s, accepts 30', () => {
    expect(code(verifyBrokerRequest(input({}, token({ claims: { exp: NOW + 31 } }))))).toBe('bad_token')
    expect(code(verifyBrokerRequest(input({}, token({ claims: { exp: NOW } }))))).toBe('bad_token')
  })

  it('tolerates 5 s of portal clock ahead, not 6', () => {
    expect(code(verifyBrokerRequest(input({}, token({ claims: { iat: NOW + 5, exp: NOW + 35 } }))))).toBe('ok')
    expect(code(verifyBrokerRequest(input({}, token({ claims: { iat: NOW + 6, exp: NOW + 36 } }))))).toBe('clock_skew')
  })

  it('rejects an expired token', () => {
    expect(code(verifyBrokerRequest(input({ nowS: NOW + 31 })))).toBe('expired')
    expect(code(verifyBrokerRequest(input({ nowS: NOW + 30 })))).toBe('ok')
  })

  it('rejects a replayed jti, per portal', () => {
    const replay = createReplayCache(60_000)
    const t = token({ claims: { jti: 'same' } })
    expect(code(verifyBrokerRequest(input({ replay }, t)))).toBe('ok')
    expect(code(verifyBrokerRequest(input({ replay }, t)))).toBe('replay')
    expect(replay.seen('portal-2', 'same', NOW + 30, NOW * 1000)).toBe(false)
  })

  it('does not burn the jti on a refused request', () => {
    const replay = createReplayCache(60_000)
    const t = token({ claims: { jti: 'j9' } })
    expect(code(verifyBrokerRequest(input({ replay, body: Buffer.from('x') }, t)))).toBe('binding_mismatch')
    expect(code(verifyBrokerRequest(input({ replay }, t)))).toBe('ok')
  })

  it('rejects a body, method or path that differs from the signed one', () => {
    expect(code(verifyBrokerRequest(input({ body: Buffer.from('{"a":2}') })))).toBe('binding_mismatch')
    expect(code(verifyBrokerRequest(input({ method: 'GET' })))).toBe('binding_mismatch')
    expect(code(verifyBrokerRequest(input({ path: '/broker/v1/me/desktops' })))).toBe('binding_mismatch')
  })

  it('compares the method case-insensitively on the request side and ignores the query', () => {
    expect(code(verifyBrokerRequest(input({ method: 'post', path: '/broker/v1/me/resolve?x=1' })))).toBe('ok')
  })

  it('refuses a portal without declared sources, before looking at the signature', () => {
    for (const allowedCidrs of [[], undefined, null, '10.0.0.0/8']) {
      const portals = new Map([['portal-1', { publicKey: KP.publicKey, allowedCidrs, matchesSource: () => true }]])
      expect(code(verifyBrokerRequest(input({ portals })))).toBe('portal_sources_missing')
      expect(code(verifyBrokerRequest(input({ portals }, token({ key: OTHER }))))).toBe('portal_sources_missing')
    }
  })

  it('enforces allowedCidrs', () => {
    const portals = (c: string[]) => new Map([['portal-1', { publicKey: KP.publicKey, allowedCidrs: c }]])
    expect(code(verifyBrokerRequest(input({ portals: portals(['192.168.0.0/16']) })))).toBe('source_refused')
    expect(code(verifyBrokerRequest(input({ portals: portals(['10.0.0.0/24']) })))).toBe('ok')
    expect(code(verifyBrokerRequest(input({ portals: portals(['10.0.0.5']) })))).toBe('ok')
    expect(code(verifyBrokerRequest(input({ portals: portals(['10.0.0.0/24']), remoteAddress: '::ffff:10.0.0.9' })))).toBe('ok')
    expect(code(verifyBrokerRequest(input({ portals: portals(['fd00::/8']), remoteAddress: 'fd12::1' })))).toBe('ok')
    expect(code(verifyBrokerRequest(input({ portals: portals(['garbage']) })))).toBe('source_refused')
  })

  it('rejects alg other than EdDSA, wrong typ and extra header fields', () => {
    for (const h of ['{"alg":"none","kid":"portal-1","typ":"pxc-vdi+jwt"}', '{"alg":"HS256","kid":"portal-1","typ":"pxc-vdi+jwt"}',
      '{"alg":"EdDSA","kid":"portal-1","typ":"JWT"}', '{"alg":"EdDSA","kid":"portal-1","typ":"pxc-vdi+jwt","x":1}']) {
      expect(code(verifyBrokerRequest(input({}, token({ hdr: h }))))).toBe('bad_token')
    }
  })

  it('rejects malformed claims', () => {
    for (const c of [{ jti: 'x'.repeat(65) }, { jti: '' }, { ua: 'x'.repeat(513) }, { iat: 1.5 }, { htm: 'post' }, { usr: { realm: 'r' } }, { usr: { realm: 'r', sub: 's', session: 'short' } }, { usr: { realm: 'r', sub: 's', other: 'x' } }, { bh: 5 }]) {
      expect(code(verifyBrokerRequest(input({}, token({ claims: c as any }))))).toBe('bad_token')
    }
  })
})

describe('server-side faults are not attacker input', () => {
  const emptyTok = token({ claims: { bh: bh(Buffer.alloc(0)) } })
  it('refuses a body that is not bytes instead of treating it as empty', () => {
    for (const body of ['{"evil":1}', undefined, null, {}, 5]) {
      expect(() => verifyBrokerRequest(input({ body }, emptyTok))).toThrow(BrokerConfigError)
    }
  })
  it('hashes a Uint8Array body as its bytes', () => {
    expect(code(verifyBrokerRequest(input({ body: new Uint8Array(BODY) })))).toBe('ok')
    expect(code(verifyBrokerRequest(input({ body: new TextEncoder().encode('{"evil":1}') }, emptyTok)))).toBe('binding_mismatch')
  })
  it('throws when the replay cache is missing or invalid', () => {
    for (const replay of [undefined, null, {}, { seen: 1 }]) {
      expect(() => verifyBrokerRequest(input({ replay }))).toThrow(BrokerConfigError)
    }
  })
  it('throws when portals is not a Map or nowS is not a number', () => {
    expect(() => verifyBrokerRequest(input({ portals: undefined }))).toThrow(BrokerConfigError)
    expect(() => verifyBrokerRequest(input({ nowS: NaN }))).toThrow(BrokerConfigError)
  })
  it('throws when the stored public key is unusable, only for that portal', () => {
    const bad = (publicKey: unknown) => new Map([['portal-1', { publicKey, allowedCidrs: ['10.0.0.0/8'] }]])
    for (const k of [undefined, 'PEM text', KP.privateKey, generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey]) {
      expect(() => verifyBrokerRequest(input({ portals: bad(k) }))).toThrow(BrokerConfigError)
    }
    // attacker input stays a code even with a broken portal elsewhere in the map
    const t = token({ hdr: '{"alg":"EdDSA","kid":"nope","typ":"pxc-vdi+jwt"}' })
    expect(code(verifyBrokerRequest(input({ portals: bad(undefined) }, t)))).toBe('unknown_portal')
  })
})

describe('createReplayCache', () => {
  it('keeps an entry until exp + ttl, then forgets it', () => {
    const c = createReplayCache(60_000)
    expect(c.seen('p', 'j', 100, 0)).toBe(false)
    expect(c.seen('p', 'j', 100, 159_000)).toBe(true)
    expect(c.seen('p', 'j', 100, 161_000)).toBe(false)
  })

  it('stays bounded and refuses when full', () => {
    const c = createReplayCache(60_000)
    for (let i = 0; i < 100_000; i++) expect(c.seen('p', 'j' + i, 1_000_000, 0)).toBe(false)
    expect(c.seen('p', 'new', 1_000_000, 0)).toBe(true)
  })
})

describe('interop with the Go signer (internal/broker/jws.go)', () => {
  it('verifies a token built the way Sign does it', () => {
    // Go: json.Marshal(jwsHeader{EdDSA, kid, typ}) then jwsClaims in struct order,
    // usr omitted when nil, ip/ua always present, base64 RawURLEncoding, bh = sha256(body).
    const body = Buffer.alloc(0)
    const hdr = '{"alg":"EdDSA","kid":"portal-1","typ":"pxc-vdi+jwt"}'
    const payload = `{"iss":"portal-1","aud":"proxcenter-broker","iat":${NOW},"exp":${NOW + 30},"jti":"${b64(Buffer.alloc(16, 7))}",` +
      `"htm":"GET","htu":"/broker/v1/status","bh":"${bh(body)}","ip":"","ua":""}`
    const si = b64(hdr) + '.' + b64(payload)
    const tok = si + '.' + b64(edSign(null, Buffer.from(si), KP.privateKey))
    expect(bh(body)).toBe('47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU') // contract example
    const pk = createPublicKey(KP.publicKey.export({ type: 'spki', format: 'pem' }))
    const r: any = verifyBrokerRequest(input({ method: 'GET', path: '/broker/v1/status', body, portals: new Map([['portal-1', { publicKey: pk, allowedCidrs: ['10.0.0.0/8'] }]]) }, tok))
    expect(r.ok).toBe(true)
    expect(r.claims.usr).toBeUndefined()
    expect(r.claims.ip).toBe('')
  })
})
