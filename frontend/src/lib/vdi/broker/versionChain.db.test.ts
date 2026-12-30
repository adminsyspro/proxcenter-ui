/**
 * roadmap#285: the portal version a portal sends (x-pxc-vdi-version) reaches
 * the guard through the whole chain: the real listener (signature checked,
 * request forwarded), then proxy() (the broker branch strips every inbound
 * x-pxc-* header but the ones it vouches for), then requireBrokerCall.
 */
import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto'
import { createRequire } from 'node:module'
import https from 'node:https'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'
import { generateSelfSigned } from '@/lib/tls/selfSigned'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: vi.fn(async () => true) }))
vi.mock('next-auth/jwt', () => ({ getToken: vi.fn(async () => null) }))
vi.mock('@/lib/demo/demo-api', () => ({ demoResponse: () => null }))

process.env.VDI_BROKER_INTERNAL_TOKEN = 'tok-chain'

const { NextRequest } = await import('next/server')
const { proxy } = await import('@/proxy')
const { requireBrokerCall, _resetGuard } = await import('./guard')

const require = createRequire(import.meta.url)
const { createBrokerListener } = require('../../../../broker-listener.mts')

const KP = generateKeyPairSync('ed25519')
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url')

function sign(method: string, path: string): string {
  const now = Math.floor(Date.now() / 1000)
  const claims = {
    iss: 'portal1', aud: 'proxcenter-broker', iat: now, exp: now + 30, jti: b64(String(Math.random())),
    htm: method, htu: path, bh: createHash('sha256').update(Buffer.alloc(0)).digest('base64url'), ip: '203.0.113.7', ua: 'UA',
  }
  const si = b64(JSON.stringify({ alg: 'EdDSA', kid: 'portal1', typ: 'pxc-vdi+jwt' })) + '.' + b64(JSON.stringify(claims))
  return 'PxcVdi ' + si + '.' + b64(edSign(null, Buffer.from(si), KP.privateKey))
}

/** The headers a route sees after proxy(): Next applies x-middleware-request-* overrides. */
function routeHeaders(res: Response): Headers {
  const out = new Headers()
  for (const name of (res.headers.get('x-middleware-override-headers') || '').split(',').filter(Boolean)) {
    const v = res.headers.get(`x-middleware-request-${name}`)
    if (v !== null) out.set(name, v)
  }
  return out
}

let listener: any
let guardStatus: number | null = null

beforeAll(async () => {
  const cert = await generateSelfSigned({ commonName: 'broker.test', sanNames: ['localhost'] })
  listener = createBrokerListener({
    port: 0, host: '127.0.0.1', refreshMs: 0, internalToken: 'tok-chain',
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    getConfig: async () => ({
      enabled: true, certPem: cert.certPem, keyPem: cert.keyPem, fingerprint: 'f'.repeat(64),
      portals: [{ id: 'portal1', publicKeyPem: KP.publicKey.export({ type: 'spki', format: 'pem' }).toString(), allowedCidrs: ['127.0.0.0/8'] }],
    }),
    // Next's side: the middleware first, then the route's guard.
    dispatch: async (req: any, res: any) => {
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers as Record<string, string>)) headers.set(k, v)
      const mw = await proxy(new NextRequest(`http://localhost${req.url}`, { method: req.method, headers }) as any)
      const access = await requireBrokerCall(new Request(`http://localhost${req.url}`, { method: req.method, headers: routeHeaders(mw) }), { user: false })
      guardStatus = access.denied ? access.denied.status : 200
      res.statusCode = guardStatus
      res.end()
    },
  })
  await listener.start()
}, 60_000)

afterAll(async () => {
  await listener?.stop()
})

beforeEach(async () => {
  _resetGuard()
  guardStatus = null
  await truncate(['vdi_portals'])
  await prismaTest.vdiPortal.create({ data: { id: 'portal1', name: 'p1', publicKey: 'k' } })
})

function get(path: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const r = https.request({ host: '127.0.0.1', port: listener.address().port, method: 'GET', path, headers, rejectUnauthorized: false }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode!))
    })
    r.on('error', reject)
    r.end()
  })
}

describe('portal version, listener to proxy() to guard', () => {
  it('records the version the portal sent', async () => {
    const status = await get('/broker/v1/status', { authorization: sign('GET', '/broker/v1/status'), 'x-pxc-vdi-version': '1.4.2' })
    expect(status).toBe(200)
    expect(guardStatus).toBe(200)
    expect((await prismaTest.vdiPortal.findUniqueOrThrow({ where: { id: 'portal1' } })).lastVersion).toBe('1.4.2')
  })

  it('keeps at most 64 characters of it, and nothing when the portal sends none', async () => {
    await get('/broker/v1/status', { authorization: sign('GET', '/broker/v1/status'), 'x-pxc-vdi-version': 'v'.repeat(200) })
    expect((await prismaTest.vdiPortal.findUniqueOrThrow({ where: { id: 'portal1' } })).lastVersion).toBe('v'.repeat(64))
    _resetGuard()
    await prismaTest.vdiPortal.update({ where: { id: 'portal1' }, data: { lastVersion: null } })
    await get('/broker/v1/status', { authorization: sign('GET', '/broker/v1/status') })
    expect((await prismaTest.vdiPortal.findUniqueOrThrow({ where: { id: 'portal1' } })).lastVersion).toBeNull()
  })
})
