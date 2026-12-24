/**
 * roadmap#285: the broker listener. Real TLS and real sockets on an ephemeral
 * port, with a fake dispatch (Next), a fake handleWs (ws-proxy) and a fake
 * ownership check.
 */
import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto'
import { createRequire } from 'node:module'
import http from 'node:http'
import https from 'node:https'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { generateSelfSigned } from '@/lib/tls/selfSigned'

const require = createRequire(import.meta.url)
// ws ships no types and @types/ws is not a dependency: load it untyped.
const { WebSocket } = require('ws')
type WebSocket = any
const { createBrokerListener, createLogMemory, internalApi } = require('../../../../broker-listener.js')
const { BrokerConfigError } = require('../../../../broker/verify.js')

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url')
const KP = generateKeyPairSync('ed25519')
const KP2 = generateKeyPairSync('ed25519')
const pubPem = (kp: any) => kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const TOKEN = 'internal-token-for-tests'
let cert: { certPem: string; keyPem: string }

beforeAll(async () => {
  cert = await generateSelfSigned({ commonName: 'broker.test', sanNames: ['localhost'] })
}, 60_000)

function sign(method: string, path: string, body: Buffer = Buffer.alloc(0), over: Record<string, unknown> = {}, kp = KP, kid = 'portal-1') {
  const now = Math.floor(Date.now() / 1000)
  const claims = {
    iss: kid, aud: 'proxcenter-broker', iat: now, exp: now + 30, jti: b64(Buffer.from(String(Math.random()))),
    htm: method, htu: path, bh: createHash('sha256').update(body).digest('base64url'), ip: '203.0.113.7', ua: 'UA',
    usr: { realm: 'r1', sub: 's1' }, ...over,
  }
  const si = b64(JSON.stringify({ alg: 'EdDSA', kid, typ: 'pxc-vdi+jwt' })) + '.' + b64(JSON.stringify(claims))
  return 'PxcVdi ' + si + '.' + b64(edSign(null, Buffer.from(si), kp.privateKey))
}

type Cfg = { enabled: boolean; licensed: boolean; certPem: string; keyPem: string; fingerprint: string; portals: any[] }
const baseCfg = (over: Partial<Cfg> = {}): Cfg => ({
  enabled: true, licensed: true, certPem: cert.certPem, keyPem: cert.keyPem, fingerprint: 'f'.repeat(64),
  portals: [{ id: 'portal-1', publicKeyPem: pubPem(KP), allowedCidrs: ['127.0.0.0/8'] }], ...over,
})

const running: any[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate()
  for (const l of running.splice(0)) await l.stop()
})

async function boot(over: Record<string, unknown> = {}, cfg: Cfg = baseCfg()) {
  let current: Cfg | Error = cfg
  const dispatched: any[] = []
  const wsCalls: any[] = []
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  const dispatch = vi.fn(async (req: any, res: any) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    dispatched.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) })
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end('{"data":1}')
  })
  const handleWs = vi.fn((ws: any, req: any) => { wsCalls.push({ ws, url: req.url }) })
  const checkOwner = vi.fn(async () => true)
  const l = createBrokerListener({
    port: 0, host: '127.0.0.1', refreshMs: 0, internalToken: TOKEN, log, dispatch, handleWs, checkOwner,
    getConfig: async () => { if (current instanceof Error) throw current; return current },
    ...over,
  })
  running.push(l)
  await l.start()
  return {
    l, dispatched, wsCalls, log, dispatch, handleWs, checkOwner,
    setConfig: (c: Cfg | Error) => { current = c },
    port: () => l.address().port as number,
  }
}

function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: Buffer) {
  return new Promise<{ status: number; headers: any; json: any }>((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, method, path, headers, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        let json: any = null
        try { json = JSON.parse(text) } catch { /* not JSON: json stays null */ }
        resolve({ status: res.statusCode!, headers: res.headers, json })
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

const signedGet = (port: number, path: string, extra: Record<string, string> = {}) =>
  call(port, 'GET', path, { authorization: sign('GET', path), ...extra })

type WsOutcome = { kind: 'open'; ws: WebSocket } | { kind: 'refused'; status: number; json: any }
function openWs(port: number, path: string, authorization?: string) {
  return new Promise<WsOutcome>((resolve) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}${path}`, { rejectUnauthorized: false, headers: authorization ? { authorization } : {} })
    sockets.push(ws)
    ws.on('open', () => resolve({ kind: 'open', ws }))
    ws.on('unexpected-response', (_req: unknown, res: any) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        let json: any = null
        try { json = JSON.parse(Buffer.concat(chunks).toString()) } catch { /* not JSON: json stays null */ }
        resolve({ kind: 'refused', status: res.statusCode!, json })
      })
    })
    ws.on('error', () => {})
  })
}
const closed = (ws: WebSocket) => new Promise<number>((r) => ws.on('close', (code: number) => r(code)))
const wsPath = (kind: string, id = 'c0ffee00-1234-4abc-8def-0123456789ab') => `/broker/v1/ws/${kind}/${id}`
const until = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 20)) }

describe('the memory of what was logged', () => {
  it('says each key once per period, keeps a bounded number of them, and is silent when full', () => {
    const first = createLogMemory(1_000, 3)
    expect(['a', 'a', 'b', 'c', 'd'].map((k) => first(k, 0))).toEqual([true, false, true, true, false])
    expect(first('a', 999)).toBe(false)
    expect(['d', 'a', 'b'].map((k) => first(k, 1_000))).toEqual([true, true, true])
    expect(first('c', 1_001)).toBe(false)
  })
})

describe('broker listener, bind address', () => {
  it('binds the loopback when no host is given and VDI_BROKER_HOST is unset', async () => {
    delete process.env.VDI_BROKER_HOST
    const t = await boot({ host: undefined })
    expect(t.l.address().address).toBe('127.0.0.1')
  })

  it('binds the address of VDI_BROKER_HOST when it is set', async () => {
    process.env.VDI_BROKER_HOST = '0.0.0.0'
    try {
      const t = await boot({ host: undefined })
      expect(t.l.address().address).toBe('0.0.0.0')
    } finally {
      delete process.env.VDI_BROKER_HOST
    }
  })

  it('lets an explicit host win over the variable', async () => {
    process.env.VDI_BROKER_HOST = '0.0.0.0'
    try {
      const t = await boot({ host: '127.0.0.1' })
      expect(t.l.address().address).toBe('127.0.0.1')
    } finally {
      delete process.env.VDI_BROKER_HOST
    }
  })
})

describe('broker listener, HTTP', () => {
  it('answers 404 for any path outside /broker/v1', async () => {
    const t = await boot()
    for (const p of ['/api/v1/vdi/pools', '/', '/api/broker/v1/status', '/broker/v2/status', '/broker/v1']) {
      const r = await call(t.port(), 'GET', p, { authorization: sign('GET', p) })
      expect(r.status).toBe(404)
    }
    expect(t.dispatch).not.toHaveBeenCalled()
  })

  it('answers 404 for traversal and encoded separators, and for /ws/ over plain HTTP', async () => {
    const t = await boot()
    for (const p of ['/broker/v1/../v1/vdi/pools', '/broker/v1/me/%2e%2e/x', '/broker/v1//status', '/broker/v1/ws/console/abc', '/broker/v1/a\\b']) {
      expect((await call(t.port(), 'GET', p)).status).toBe(404)
    }
    expect(t.dispatch).not.toHaveBeenCalled()
  })

  it('hands a signed request to dispatch with the rewritten URL and the verified identity', async () => {
    const t = await boot()
    const forged = b64(JSON.stringify({ portalId: 'evil', usr: { realm: 'x', sub: 'y' }, ip: '1.1.1.1', ua: 'x' }))
    const r = await signedGet(t.port(), '/broker/v1/me/desktops', { 'x-pxc-broker-identity': forged, 'x-pxc-broker-token': 'client-token', 'x-forwarded-for': '9.9.9.9' })
    expect(r.status).toBe(200)
    expect(t.dispatched).toHaveLength(1)
    const d = t.dispatched[0]
    expect(d.url).toBe('/api/broker/v1/me/desktops')
    expect(d.headers['x-pxc-broker-token']).toBe(TOKEN)
    expect(JSON.parse(Buffer.from(d.headers['x-pxc-broker-identity'], 'base64url').toString())).toEqual({
      portalId: 'portal-1', usr: { realm: 'r1', sub: 's1' }, ip: '203.0.113.7', ua: 'UA', version: null,
    })
    expect(d.headers.authorization).toBeUndefined()
  })

  it('carries the portal version header into the identity, cut to 64 characters', async () => {
    const t = await boot()
    await signedGet(t.port(), '/broker/v1/status', { 'x-pxc-vdi-version': '2.0.1' })
    await signedGet(t.port(), '/broker/v1/status', { 'x-pxc-vdi-version': 'x'.repeat(300) })
    const versions = t.dispatched.map((d) => JSON.parse(Buffer.from(d.headers['x-pxc-broker-identity'], 'base64url').toString()).version)
    expect(versions).toEqual(['2.0.1', 'x'.repeat(64)])
  })

  it('carries the raw body to dispatch, and drops a query string the signature does not cover', async () => {
    const t = await boot()
    const body = Buffer.from('{"email":"a@b.c"}')
    const path = '/broker/v1/me/resolve'
    const r = await call(t.port(), 'POST', path + '?evil=1', { authorization: sign('POST', path, body), 'content-type': 'application/json', 'content-length': String(body.length) }, body)
    expect(r.status).toBe(200)
    expect(t.dispatched[0].body.equals(body)).toBe(true)
    expect(t.dispatched[0].url).toBe('/api/broker/v1/me/resolve')
  })

  it('refuses an unsigned or badly signed request with 401 and never dispatches', async () => {
    const t = await boot()
    const r = await call(t.port(), 'GET', '/broker/v1/me/desktops')
    expect(r.status).toBe(401)
    expect(r.json).toEqual({ error: 'no_token' })
    const other = await call(t.port(), 'GET', '/broker/v1/me/desktops', { authorization: sign('GET', '/broker/v1/me/desktops', Buffer.alloc(0), {}, KP2) })
    expect(other.status).toBe(401)
    expect(other.json).toEqual({ error: 'bad_signature' })
    const wrongPath = await call(t.port(), 'GET', '/broker/v1/me/desktops', { authorization: sign('GET', '/broker/v1/status') })
    expect(wrongPath.json).toEqual({ error: 'binding_mismatch' })
    expect(t.dispatch).not.toHaveBeenCalled()
  })

  it('refuses a replayed token', async () => {
    const t = await boot()
    const a = sign('GET', '/broker/v1/status')
    expect((await call(t.port(), 'GET', '/broker/v1/status', { authorization: a })).status).toBe(200)
    const again = await call(t.port(), 'GET', '/broker/v1/status', { authorization: a })
    expect(again.status).toBe(401)
    expect(again.json).toEqual({ error: 'replay' })
  })

  it('answers 413 for a 65 KiB body, accepts 64 KiB, and gives me/resolve 320 KiB', async () => {
    const t = await boot()
    const send = (path: string, size: number, method = 'POST') => {
      const body = Buffer.alloc(size, 0x61)
      return call(t.port(), method, path, { authorization: sign(method, path, body), 'content-length': String(size) }, body)
    }
    expect((await send('/broker/v1/me/preferences', 64 * 1024, 'PUT')).status).toBe(200)
    expect((await send('/broker/v1/me/preferences', 65 * 1024, 'PUT')).status).toBe(413)
    expect((await send('/broker/v1/me/resolve', 300 * 1024)).status).toBe(200)
    expect((await send('/broker/v1/me/resolve', 321 * 1024)).status).toBe(413)
    expect(t.dispatched).toHaveLength(2)
  })

  it('caps a chunked body that lies about its length', async () => {
    const t = await boot()
    const path = '/broker/v1/me/preferences'
    const r = await new Promise<number>((resolve) => {
      const req = https.request({ host: '127.0.0.1', port: t.port(), method: 'PUT', path, headers: { authorization: sign('PUT', path), 'transfer-encoding': 'chunked' }, rejectUnauthorized: false }, (res) => { res.resume(); resolve(res.statusCode!) })
      req.on('error', () => resolve(0))
      req.write(Buffer.alloc(40 * 1024, 1)); req.write(Buffer.alloc(40 * 1024, 1)); req.end()
    })
    expect([413, 0]).toContain(r)
    expect(t.dispatch).not.toHaveBeenCalled()
  })

  it('accepts GET, POST and PUT only', async () => {
    const t = await boot()
    const r = await call(t.port(), 'DELETE', '/broker/v1/me/sessions/x', { authorization: sign('DELETE', '/broker/v1/me/sessions/x') })
    expect(r.status).toBe(405)
    expect(t.dispatch).not.toHaveBeenCalled()
  })

  it('takes the source address from the socket, never from X-Forwarded-For', async () => {
    const t = await boot({}, baseCfg({ portals: [{ id: 'portal-1', publicKeyPem: pubPem(KP), allowedCidrs: ['10.0.0.0/8'] }] }))
    const r = await signedGet(t.port(), '/broker/v1/status', { 'x-forwarded-for': '10.1.2.3', 'x-real-ip': '10.1.2.3' })
    expect(r.status).toBe(401)
    expect(r.json).toEqual({ error: 'source_refused' })
    const t2 = await boot({}, baseCfg({ portals: [{ id: 'portal-1', publicKeyPem: pubPem(KP), allowedCidrs: ['127.0.0.0/8'] }] }))
    expect((await signedGet(t2.port(), '/broker/v1/status')).status).toBe(200)
  })

  it('answers 500 on a server-side fault and does not log the token', async () => {
    const tok = sign('GET', '/broker/v1/status')
    const t = await boot({ verify: () => { throw new BrokerConfigError('replay cache missing') } })
    const r = await call(t.port(), 'GET', '/broker/v1/status', { authorization: tok })
    expect(r.status).toBe(500)
    expect(t.dispatch).not.toHaveBeenCalled()
    expect(t.log.error).toHaveBeenCalled()
    expect(JSON.stringify(t.log.error.mock.calls)).not.toContain(tok.slice(10))
  })

  it('answers 500 when it has no internal token to hand to Next', async () => {
    const t = await boot({ internalToken: '' })
    expect((await signedGet(t.port(), '/broker/v1/status')).status).toBe(500)
    expect(t.dispatch).not.toHaveBeenCalled()
  })
})

describe('broker listener, dispatch faults', () => {
  it('answers 500, logs and keeps the process alive when dispatch rejects', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const t = await boot({ dispatch: async () => { throw new Error('next exploded') } })
      const r = await signedGet(t.port(), '/broker/v1/status')
      expect(r.status).toBe(500)
      expect(r.json).toEqual({ error: 'internal_error' })
      expect(t.log.error).toHaveBeenCalled()
      await new Promise((res) => setTimeout(res, 50))
      expect(unhandled).not.toHaveBeenCalled()
      expect((await signedGet(t.port(), '/broker/v1/status')).status).toBe(500)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('answers 500 when dispatch throws synchronously', async () => {
    const t = await boot({ dispatch: () => { throw new Error('sync') } })
    expect((await signedGet(t.port(), '/broker/v1/status')).status).toBe(500)
  })

  it('still delivers the response of a dispatch that never reads the body', async () => {
    const t = await boot({ dispatch: (req: any, res: any) => { req.destroy(); res.statusCode = 200; res.end('{"data":1}') } })
    const body = Buffer.from('{"a":1}')
    const path = '/broker/v1/me/preferences'
    const r = await call(t.port(), 'PUT', path, { authorization: sign('PUT', path, body), 'content-length': String(body.length) }, body)
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ data: 1 })
  })
})

describe('broker listener, config', () => {
  it('leaves out a portal whose key does not parse, keeps the others, and logs it', async () => {
    const t = await boot({}, baseCfg({ portals: [
      { id: 'broken', publicKeyPem: '-----BEGIN PUBLIC KEY-----\nnope\n-----END PUBLIC KEY-----', allowedCidrs: ['127.0.0.0/8'] },
      { id: 'rsa', publicKeyPem: generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString(), allowedCidrs: ['127.0.0.0/8'] },
      { id: 'portal-1', publicKeyPem: pubPem(KP), allowedCidrs: ['127.0.0.0/8'] },
    ] }))
    expect((await signedGet(t.port(), '/broker/v1/status')).status).toBe(200)
    const r = await call(t.port(), 'GET', '/broker/v1/status', { authorization: sign('GET', '/broker/v1/status', Buffer.alloc(0), {}, KP, 'broken') })
    expect(r.json).toEqual({ error: 'unknown_portal' })
    expect(t.log.error).toHaveBeenCalled()
  })

  it('keeps the last good config when a reload fails', async () => {
    const t = await boot()
    t.setConfig(new Error('next is down'))
    await t.l.reload()
    expect((await signedGet(t.port(), '/broker/v1/status')).status).toBe(200)
  })

  describe('a portal calling from an address that is not declared', () => {
    const cfg = () => baseCfg({ portals: ['portal-1', 'portal-2'].map(id => ({ id, publicKeyPem: pubPem(KP), allowedCidrs: ['10.0.0.0/8'] })) })
    const line = (id: string) => `[broker] portal ${id}: refused from 127.0.0.1, not one of its declared sources (source_refused)`
    const get = (port: number, kid = 'portal-1') => call(port, 'GET', '/broker/v1/status', { authorization: sign('GET', '/broker/v1/status', Buffer.alloc(0), {}, KP, kid) })

    it('is logged with the address seen, over HTTP and on an upgrade, the answer staying the bare code', async () => {
      const t = await boot({}, cfg())
      expect(await get(t.port())).toMatchObject({ status: 401, json: { error: 'source_refused' } })
      expect(t.log.warn.mock.calls).toEqual([[line('portal-1')]])
      const path = wsPath('console')
      expect(await openWs(t.port(), path, sign('GET', path, Buffer.alloc(0), {}, KP, 'portal-2'))).toMatchObject({ kind: 'refused', status: 401, json: { error: 'source_refused' } })
      expect(t.log.warn.mock.calls).toEqual([[line('portal-1')], [line('portal-2')]])
    })

    it('is logged once per portal and address in 10 minutes', async () => {
      let now = 1_000_000
      const t = await boot({ rateNow: () => now }, cfg())
      for (let i = 0; i < 3; i++) await get(t.port())
      const path = wsPath('spice')
      await openWs(t.port(), path, sign('GET', path))
      now += 10 * 60_000 - 1
      await get(t.port())
      expect(t.log.warn).toHaveBeenCalledTimes(1)
      now += 1
      await get(t.port())
      expect(t.log.warn).toHaveBeenCalledTimes(2)
    })

    it('says nothing of a portal nobody declared', async () => {
      const t = await boot({}, cfg())
      expect((await get(t.port(), 'nobody')).json).toEqual({ error: 'unknown_portal' })
      expect(t.log.warn).not.toHaveBeenCalled()
    })
  })

  it('refuses a portal without sources with 401, over HTTP and on an upgrade', async () => {
    const t = await boot({}, baseCfg({ portals: [{ id: 'portal-1', publicKeyPem: pubPem(KP), allowedCidrs: [] }] }))
    const r = await signedGet(t.port(), '/broker/v1/status')
    expect(r.status).toBe(401)
    expect(r.json).toEqual({ error: 'portal_sources_missing' })
    expect(await openWs(t.port(), wsPath('console'), sign('GET', wsPath('console')))).toMatchObject({ kind: 'refused', status: 401, json: { error: 'portal_sources_missing' } })
    expect(t.dispatch).not.toHaveBeenCalled()
    expect(t.checkOwner).not.toHaveBeenCalled()
  })

  it('logs a portal without sources once, and again only after its config changed', async () => {
    const cfg = (one: string[], two: string[]) => baseCfg({ portals: [
      { id: 'portal-1', publicKeyPem: pubPem(KP), allowedCidrs: one },
      { id: 'portal-2', publicKeyPem: pubPem(KP2), allowedCidrs: two },
    ] })
    const t = await boot({}, cfg([], ['127.0.0.0/8']))
    const lines = () => t.log.error.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('source'))
    expect(lines()).toEqual([expect.stringContaining('portal-1')])
    await signedGet(t.port(), '/broker/v1/status')
    await signedGet(t.port(), '/broker/v1/status')
    await t.l.reload()
    t.setConfig(new Error('next is down'))
    await t.l.reload()
    t.setConfig(cfg([], ['127.0.0.0/8']))
    await t.l.reload()
    expect(lines()).toHaveLength(1)
    t.setConfig(cfg([], []))
    await t.l.reload()
    expect(lines()).toHaveLength(2)
    expect(lines()[1]).toContain('portal-2')
    t.setConfig(cfg(['127.0.0.0/8'], []))
    await t.l.reload()
    t.setConfig(cfg([], []))
    await t.l.reload()
    expect(lines()).toHaveLength(3)
    expect(lines()[2]).toContain('portal-1')
  })

  it('refuses everything once the broker is disabled', async () => {
    const t = await boot()
    t.setConfig(baseCfg({ enabled: false }))
    await t.l.reload()
    expect((await signedGet(t.port(), '/broker/v1/status')).json).toEqual({ error: 'unknown_portal' })
  })
})

describe('broker listener, WebSocket', () => {
  it('hands a signed console upgrade to handleWs with the ws-proxy path', async () => {
    const t = await boot()
    const o = await openWs(t.port(), wsPath('console'), sign('GET', wsPath('console')))
    expect(o.kind).toBe('open')
    await until(() => t.wsCalls.length === 1)
    expect(t.wsCalls[0].url).toBe('/ws/console/c0ffee00-1234-4abc-8def-0123456789ab')
    expect(t.checkOwner).toHaveBeenCalledWith(expect.objectContaining({ kind: 'console', id: 'c0ffee00-1234-4abc-8def-0123456789ab', usr: { realm: 'r1', sub: 's1' }, portalId: 'portal-1' }))
  })

  it('does the same for SPICE', async () => {
    const t = await boot()
    const o = await openWs(t.port(), wsPath('spice'), sign('GET', wsPath('spice')))
    expect(o.kind).toBe('open')
    await until(() => t.wsCalls.length === 1)
    expect(t.wsCalls[0].url).toBe('/ws/spice/c0ffee00-1234-4abc-8def-0123456789ab')
  })

  it('answers 404 to /ws/shell and to any other upgrade path', async () => {
    const t = await boot()
    for (const p of ['/broker/v1/ws/shell/abc', '/ws/console/abc', '/broker/v1/ws/console', '/broker/v1/status']) {
      const o = await openWs(t.port(), p, sign('GET', p))
      expect(o).toMatchObject({ kind: 'refused', status: 404 })
    }
    expect(t.handleWs).not.toHaveBeenCalled()
  })

  it('refuses an unsigned upgrade with 401', async () => {
    const t = await boot()
    expect(await openWs(t.port(), wsPath('console'))).toMatchObject({ kind: 'refused', status: 401, json: { error: 'no_token' } })
    expect(t.handleWs).not.toHaveBeenCalled()
  })

  it('refuses a token without usr with 401', async () => {
    const t = await boot()
    const a = sign('GET', wsPath('console'), Buffer.alloc(0), { usr: undefined })
    expect(await openWs(t.port(), wsPath('console'), a)).toMatchObject({ kind: 'refused', status: 401, json: { error: 'usr_required' } })
  })

  it('refuses an upgrade with 403 feature_required when the licence is off', async () => {
    const t = await boot({}, baseCfg({ licensed: false }))
    expect(await openWs(t.port(), wsPath('console'), sign('GET', wsPath('console')))).toMatchObject({ kind: 'refused', status: 403, json: { error: 'feature_required' } })
    expect(t.handleWs).not.toHaveBeenCalled()
  })

  it('closes open sockets with 4403 when a reload says the licence is gone', async () => {
    const t = await boot()
    const o = await openWs(t.port(), wsPath('console'), sign('GET', wsPath('console')))
    if (o.kind !== 'open') throw new Error('expected open')
    await until(() => t.wsCalls.length === 1)
    const c = closed(o.ws)
    t.setConfig(baseCfg({ licensed: false }))
    await t.l.reload()
    expect(await c).toBe(4403)
  })

  it('closes the sockets of a portal a reload no longer lists with 4401, and leaves the others', async () => {
    const t = await boot({}, baseCfg({ portals: [
      { id: 'portal-1', publicKeyPem: pubPem(KP), allowedCidrs: ['127.0.0.0/8'] },
      { id: 'portal-2', publicKeyPem: pubPem(KP2), allowedCidrs: ['127.0.0.0/8'] },
    ] }))
    const a = await openWs(t.port(), wsPath('console', 'aaa'), sign('GET', wsPath('console', 'aaa')))
    const b = await openWs(t.port(), wsPath('console', 'bbb'), sign('GET', wsPath('console', 'bbb'), Buffer.alloc(0), {}, KP2, 'portal-2'))
    if (a.kind !== 'open' || b.kind !== 'open') throw new Error('expected open')
    await until(() => t.wsCalls.length === 2)
    const ca = closed(a.ws)
    t.setConfig(baseCfg({ portals: [{ id: 'portal-2', publicKeyPem: pubPem(KP2), allowedCidrs: ['127.0.0.0/8'] }] }))
    await t.l.reload()
    expect(await ca).toBe(4401)
    await new Promise((r) => setTimeout(r, 100))
    expect((b.ws as WebSocket).readyState).toBe(WebSocket.OPEN)
  })

  it('closes the sockets of a portal whose key was replaced', async () => {
    const t = await boot()
    const a = await openWs(t.port(), wsPath('console'), sign('GET', wsPath('console')))
    if (a.kind !== 'open') throw new Error('expected open')
    await until(() => t.wsCalls.length === 1)
    const c = closed(a.ws)
    t.setConfig(baseCfg({ portals: [{ id: 'portal-1', publicKeyPem: pubPem(KP2), allowedCidrs: ['127.0.0.0/8'] }] }))
    await t.l.reload()
    expect(await c).toBe(4401)
  })

  it('answers 429 to the 61st opening of one user within a minute, and counts users apart', async () => {
    let clock = 1_000_000
    const t = await boot({ rateNow: () => clock })
    const open = (sub: string) => { const p = wsPath('console'); return openWs(t.port(), p, sign('GET', p, Buffer.alloc(0), { usr: { realm: 'r1', sub } })) }
    for (let i = 0; i < 60; i++) expect((await open('s1')).kind).toBe('open')
    const r = await open('s1')
    expect(r).toMatchObject({ kind: 'refused', status: 429 })
    expect((await open('s2')).kind).toBe('open')
    clock += 61_000
    expect((await open('s1')).kind).toBe('open')
  }, 60_000)

  it('closes with 4403 a console whose VDI session belongs to another VdiUser', async () => {
    const t = await boot({ checkOwner: vi.fn(async () => false) })
    const o = await openWs(t.port(), wsPath('console'), sign('GET', wsPath('console')))
    if (o.kind !== 'open') throw new Error('expected open')
    expect(await closed(o.ws)).toBe(4403)
    expect(t.handleWs).not.toHaveBeenCalled()
  })

  it('asks the ownership check about the portal that signed, not only its user', async () => {
    const t = await boot()
    await openWs(t.port(), wsPath('spice', 'sp-1'), sign('GET', wsPath('spice', 'sp-1')))
    expect(t.checkOwner).toHaveBeenCalledWith({ kind: 'spice', id: 'sp-1', usr: { realm: 'r1', sub: 's1' }, portalId: 'portal-1' })
  })

  it('fails closed when the ownership check throws', async () => {
    const t = await boot({ checkOwner: vi.fn(async () => { throw new Error('boom') }) })
    const o = await openWs(t.port(), wsPath('spice'), sign('GET', wsPath('spice')))
    if (o.kind !== 'open') throw new Error('expected open')
    expect(await closed(o.ws)).toBe(4403)
    expect(t.handleWs).not.toHaveBeenCalled()
  })

  it('refuses a replayed upgrade token', async () => {
    const t = await boot()
    const a = sign('GET', wsPath('console'))
    expect((await openWs(t.port(), wsPath('console'), a)).kind).toBe('open')
    expect(await openWs(t.port(), wsPath('console'), a)).toMatchObject({ kind: 'refused', status: 401, json: { error: 'replay' } })
  })
})

describe('broker listener, internal calls to Next', () => {
  // A Next that accepted the socket but never answers: the first config call
  // and the ownership check hang, the second config call is answered.
  async function stallingNext(answerFrom: number) {
    let calls = 0
    const held: http.ServerResponse[] = []
    const srv = http.createServer((req, res) => {
      calls += 1
      if (calls < answerFrom || req.url !== '/api/internal/vdi/broker-config') { held.push(res); return }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(baseCfg()))
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as any).port as number
    return { port, close: () => { for (const r of held) r.destroy(); srv.closeAllConnections(); srv.close() } }
  }

  it('names the portal in the ownership call', async () => {
    const bodies: any[] = []
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
      res.end('{"owned":true}')
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    try {
      const api = internalApi((srv.address() as any).port, 's')
      expect(await api.checkOwner({ kind: 'console', id: 'x', usr: { realm: 'r1', sub: 's1' }, portalId: 'portal-1' })).toBe(true)
      expect(bodies).toEqual([{ kind: 'console', sessionId: 'x', realm: 'r1', sub: 's1', portalId: 'portal-1' }])
    } finally {
      srv.closeAllConnections()
      srv.close()
    }
  })

  it('gives up a hung config or ownership call after the timeout', async () => {
    const next = await stallingNext(Infinity)
    try {
      const api = internalApi(next.port, 's', { timeoutMs: 200 })
      const t0 = Date.now()
      await expect(api.getConfig()).rejects.toThrow()
      await expect(api.checkOwner({ kind: 'console', id: 'x', usr: { realm: 'r1', sub: 's1' } })).rejects.toThrow()
      expect(Date.now() - t0).toBeLessThan(2000)
    } finally {
      next.close()
    }
  }, 4000)

  it('does not let a hung config call block the next reload', async () => {
    const next = await stallingNext(2)
    try {
      const api = internalApi(next.port, 's', { timeoutMs: 200 })
      const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
      const l = createBrokerListener({ port: 0, host: '127.0.0.1', refreshMs: 0, internalToken: TOKEN, log, dispatch: vi.fn(), handleWs: vi.fn(), getConfig: api.getConfig })
      running.push(l)
      await l.start()
      expect(l.address()).toBeNull()
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('config not loaded'), expect.anything())
      await l.reload()
      expect(l.address()).not.toBeNull()
    } finally {
      next.close()
    }
  }, 4000)
})
