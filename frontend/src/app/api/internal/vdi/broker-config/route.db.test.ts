/**
 * roadmap#285: the config the broker listener pulls (certificate, portals).
 */
import { generateKeyPairSync } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'

const m = vi.hoisted(() => ({ hasServerFeature: vi.fn(async () => true) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: m.hasServerFeature }))

const { GET } = await import('./route')
const { getBrokerConfigSeenAt } = await import('@/lib/vdi/broker/listenerState')

const ok = { 'X-Internal-Caller': 'proxcenter-ws-proxy', 'X-Internal-Secret': 'vdi-secret' }
const req = (headers: Record<string, string> = ok) => new Request('http://localhost/api/internal/vdi/broker-config', { headers })
const pem = () => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()

beforeEach(async () => {
  process.env.APP_SECRET = 'vdi-secret'
  process.env.VDI_BROKER_PORT = '11443'
  m.hasServerFeature.mockReset()
  m.hasServerFeature.mockResolvedValue(true)
  await truncate(['vdi_portals', 'vdi_broker_identity'])
})

describe('GET /api/internal/vdi/broker-config', () => {
  it('refuses a caller without the internal secret', async () => {
    const res = await GET(req({ 'X-Internal-Caller': 'proxcenter-ws-proxy' }))
    expect(res.status).toBe(403)
    expect(await prismaTest.vdiBrokerIdentity.count()).toBe(0)
  })

  it('creates the certificate on the first call and serves the same fingerprint on the second', async () => {
    const a = await (await GET(req())).json()
    const b = await (await GET(req())).json()
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(b.fingerprint).toBe(a.fingerprint)
    expect(b.certPem).toBe(a.certPem)
    expect(a.keyPem).toContain('PRIVATE KEY')
    expect(await prismaTest.vdiBrokerIdentity.count()).toBe(1)
    // the key is stored encrypted, never in clear
    const row = await prismaTest.vdiBrokerIdentity.findFirstOrThrow()
    expect(row.keyEnc).not.toContain('PRIVATE KEY')
  }, 30_000)

  it('returns the enabled portals with their key and allowed sources', async () => {
    await prismaTest.vdiPortal.createMany({ data: [
      { id: 'p1', name: 'one', publicKey: pem(), allowedCidrs: ['10.0.0.0/8'] },
      { id: 'p2', name: 'two', publicKey: pem(), enabled: false },
    ] })
    const body = await (await GET(req())).json()
    expect(body.enabled).toBe(true)
    expect(body.licensed).toBe(true)
    expect(body.portals).toEqual([{ id: 'p1', publicKeyPem: expect.stringContaining('PUBLIC KEY'), allowedCidrs: ['10.0.0.0/8'] }])
  }, 30_000)

  it('is disabled without a broker port', async () => {
    delete process.env.VDI_BROKER_PORT
    expect((await (await GET(req())).json()).enabled).toBe(false)
  }, 30_000)

  it('reports licensed false on a missing licence and on any error (fail closed)', async () => {
    m.hasServerFeature.mockResolvedValue(false)
    expect((await (await GET(req())).json()).licensed).toBe(false)
    m.hasServerFeature.mockRejectedValue(new Error('license service down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect((await res.json()).licensed).toBe(false)
  }, 30_000)

  it('records the time of the call', async () => {
    const before = Date.now()
    await GET(req())
    expect(getBrokerConfigSeenAt()!.getTime()).toBeGreaterThanOrEqual(before)
  }, 30_000)
})
