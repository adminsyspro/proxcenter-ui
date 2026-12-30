/**
 * roadmap#285: the broker listener. Real TLS and real sockets on an ephemeral
 * port, with a fake dispatch (Next).
 */
import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto'
import { createRequire } from 'node:module'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { generateSelfSigned } from '@/lib/tls/selfSigned'

const require = createRequire(import.meta.url)
// ws ships no types and @types/ws is not a dependency: load it untyped.
const { WebSocket } = require('ws')
const { createBrokerListener, createLogMemory, internalApi } = require('../../../../broker-listener.mts')
const { BrokerConfigError } = require('../../../../broker-verify.mts')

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

type Cfg = { enabled: boolean; certPem: string; keyPem: string; fingerprint: string; portals: any[] }
const baseCfg = (over: Partial<Cfg> = {}): Cfg => ({
  enabled: true, certPem: cert.certPem, keyPem: cert.keyPem, fingerprint: 'f'.repeat(64),
  portals: [{ id: 'portal-1', publicKeyPem: pubPem(KP), allowedCidrs: ['127.0.0.0/8'] }], ...over,
})

const running: any[] = []
afterEach(async () => {
  for (const l of running.splice(0)) await l.stop()
})

async function boot(over: Record<string, unknown> = {}, cfg: Cfg = baseCfg()) {
  let current: Cfg | Error = cfg
  const dispatched: any[] = []
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  const dispatch = vi.fn(async (req: any, res: any) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    dispatched.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) })
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end('{"data":1}')
  })
  const l = createBrokerListener({
    port: 0, host: '127.0.0.1', refreshMs: 0, internalToken: TOKEN, log, dispatch,
    getConfig: async () => { if (current instanceof Error) throw current; return current },
    ...over,
  })
  running.push(l)
  await l.start()
  return {
    l, dispatched, log, dispatch,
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

/** How the listener answers a request to upgrade to a WebSocket. */
function upgrade(port: number, path: string, authorization?: string) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}${path}`, { rejectUnauthorized: false, headers: authorization ? { authorization } : {} })
    ws.on('open', () => { ws.terminate(); reject(new Error(`${path} was upgraded`)) })
    ws.on('unexpected-response', (_req: unknown, res: any) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : null })
      })
    })
    ws.on('error', () => {})
  })
}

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

  it('answers 404 for traversal and encoded separators', async () => {
    const t = await boot()
    for (const p of ['/broker/v1/../v1/vdi/pools', '/broker/v1/me/%2e%2e/x', '/broker/v1//status', '/broker/v1/a\\b']) {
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

    it('is logged with the address seen, the answer staying the bare code', async () => {
      const t = await boot({}, cfg())
      expect(await get(t.port())).toMatchObject({ status: 401, json: { error: 'source_refused' } })
      expect(t.log.warn.mock.calls).toEqual([[line('portal-1')]])
      expect(await get(t.port(), 'portal-2')).toMatchObject({ status: 401, json: { error: 'source_refused' } })
      expect(t.log.warn.mock.calls).toEqual([[line('portal-1')], [line('portal-2')]])
    })

    it('is logged once per portal and address in 10 minutes', async () => {
      let now = 1_000_000
      const t = await boot({ rateNow: () => now }, cfg())
      for (let i = 0; i < 3; i++) await get(t.port())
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

  it('refuses a portal without sources with 401', async () => {
    const t = await boot({}, baseCfg({ portals: [{ id: 'portal-1', publicKeyPem: pubPem(KP), allowedCidrs: [] }] }))
    const r = await signedGet(t.port(), '/broker/v1/status')
    expect(r.status).toBe(401)
    expect(r.json).toEqual({ error: 'portal_sources_missing' })
    expect(t.dispatch).not.toHaveBeenCalled()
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
  it('refuses every upgrade with 404, the consoles it once carried included, signed or not, and still serves signed requests', async () => {
    const t = await boot()
    for (const p of ['/broker/v1/ws/console/x', '/broker/v1/ws/spice/x', '/broker/v1/ws/shell/x', '/ws/console/x', '/broker/v1/status']) {
      for (const authorization of [sign('GET', p), undefined]) {
        expect(await upgrade(t.port(), p, authorization), p).toEqual({ status: 404, json: { error: 'not_found' } })
      }
    }
    expect(t.dispatch).not.toHaveBeenCalled()
    expect((await signedGet(t.port(), '/broker/v1/status')).status).toBe(200)
    expect(t.dispatch).toHaveBeenCalledTimes(1)
  })
})

describe('broker listener, the connection it answers itself', () => {
  const UPGRADE = 'GET /broker/v1/ws/console/x HTTP/1.1\r\nHost: broker\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
  const clients: tls.TLSSocket[] = []
  afterEach(() => {
    for (const c of clients.splice(0)) c.destroy()
    vi.restoreAllMocks()
  })

  /** A listener, and the sockets its server holds. */
  async function listening() {
    const held: tls.TLSSocket[] = []
    const create = https.createServer
    vi.spyOn(https, 'createServer').mockImplementation((...a: unknown[]) => {
      const srv: https.Server = (create as any)(...a)
      srv.on('secureConnection', (socket: tls.TLSSocket) => held.push(socket))
      return srv
    })
    return { ...(await boot()), held }
  }

  /** A client that never ends its side by itself. */
  async function client(port: number) {
    // allowHalfOpen is a documented option that the types lack: not in a literal.
    const options = { host: '127.0.0.1', port, rejectUnauthorized: false, allowHalfOpen: true }
    const c = tls.connect(options)
    clients.push(c)
    c.on('error', () => {})
    await new Promise<void>(res => c.once('secureConnect', () => res()))
    return c
  }

  const answered = (c: tls.TLSSocket) => new Promise<string>((res) => {
    let text = ''
    c.on('data', (d) => { text += d })
    c.once('end', () => res(text))
  })

  it.each([
    ['an upgrade', UPGRADE, 404],
    ['an upgrade and one byte in the same packet', `${UPGRADE}x`, 404],
    ['what is not HTTP', 'nonsense\r\n\r\n', 400],
  ])('lets go of a client that sent %s, read its answer and left', async (_what, sent, status) => {
    const t = await listening()
    const c = await client(t.port())
    const text = answered(c)
    c.write(sent)
    expect(await text).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `))
    c.destroy()
    await vi.waitFor(() => expect(t.held.map(s => s.destroyed)).toEqual([true]), { timeout: 2_000 })
  })

  it('answers 404 and lets go of a client whose extra byte comes in a packet of its own', async () => {
    const t = await listening()
    const c = await client(t.port())
    c.setNoDelay(true)
    const text = answered(c)
    c.write(UPGRADE)
    c.write('x')
    expect(await text).toMatch(/^HTTP\/1\.1 404 [^]*\{"error":"not_found"\}$/)
    c.destroy()
    await vi.waitFor(() => expect(t.held.map(s => s.destroyed)).toEqual([true]), { timeout: 2_000 })
  })

  it.each([
    ['an upgrade', UPGRADE],
    ['an upgrade and one byte', `${UPGRADE}x`],
    ['what is not HTTP', 'nonsense\r\n\r\n'],
  ])('lets go of a client that sent %s, and neither reads nor leaves; it does not hold back the stop', async (_what, sent) => {
    const t = await listening()
    const c = await client(t.port())
    c.write(sent)
    await vi.waitFor(() => expect(t.held.map(s => s.destroyed)).toEqual([true]), { timeout: 2_000 })
    const from = Date.now()
    await t.l.stop()
    expect(Date.now() - from).toBeLessThan(1_000)
  })
})

describe('broker listener, a client that never gets to TLS', () => {
  const clients: net.Socket[] = []
  afterEach(() => {
    for (const c of clients.splice(0)) c.destroy()
    vi.restoreAllMocks()
  })

  /** A listener, the TCP connections its server took, and the options of its server. */
  async function listening(over: Record<string, unknown> = {}) {
    const taken: net.Socket[] = []
    const create = https.createServer
    const made = vi.spyOn(https, 'createServer').mockImplementation((...a: unknown[]) => {
      const srv: https.Server = (create as any)(...a)
      srv.on('connection', (socket: net.Socket) => taken.push(socket))
      return srv
    })
    return { ...(await boot(over)), taken, options: () => made.mock.calls[0][0] as https.ServerOptions }
  }

  async function connect(port: number) {
    const c = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true })
    clients.push(c)
    c.on('error', () => {})
    await new Promise<void>(res => c.once('connect', () => res()))
    return c
  }

  it.each([
    ['stays silent', () => {}],
    ['stays silent, then leaves', (c: net.Socket) => { setTimeout(() => c.destroy(), 100) }],
    ['stops in the middle of its hello', (c: net.Socket) => { c.write(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01])) }],
    ['speaks something else', (c: net.Socket) => { c.write('GET / HTTP/1.1\r\nHost: broker\r\n\r\n') }],
  ])('lets go of one that %s, and does not hold back the stop', async (_what, then) => {
    const t = await listening({ handshakeTimeout: 300 })
    then(await connect(t.port()))
    await vi.waitFor(() => expect(t.taken.map(s => s.destroyed)).toEqual([true]), { timeout: 3_000 })
    expect((await signedGet(t.port(), '/broker/v1/status')).status).toBe(200)
    const from = Date.now()
    await t.l.stop()
    expect(Date.now() - from).toBeLessThan(1_000)
  })

  it('waits for TLS no longer than for the headers of a request', async () => {
    const t = await listening()
    expect(t.options().handshakeTimeout).toBe(15_000)
  })
})

describe('broker listener, internal calls to Next', () => {
  // A Next that accepted the socket but never answers the first config call,
  // and answers the second one.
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

  it('gives up a hung config call after the timeout', async () => {
    const next = await stallingNext(Infinity)
    try {
      const api = internalApi(next.port, 's', { timeoutMs: 200 })
      const t0 = Date.now()
      await expect(api.getConfig()).rejects.toThrow()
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
      const l = createBrokerListener({ port: 0, host: '127.0.0.1', refreshMs: 0, internalToken: TOKEN, log, dispatch: vi.fn(), getConfig: api.getConfig })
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
