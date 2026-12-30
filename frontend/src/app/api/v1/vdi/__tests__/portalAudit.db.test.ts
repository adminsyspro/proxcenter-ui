/**
 * roadmap#285: the real withAudit wrapper on the portal routes. It copies the
 * request body into the audit row, so a key pasted in `publicKey` (accepted or
 * refused, a private key included) must reach the journal redacted.
 */
import { generateKeyPairSync } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, resetVdi } from './vdiFixtures'

const auditMock = vi.hoisted(() => vi.fn(async () => 'a'))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', async (io) => ({ ...(await io<typeof import('@/lib/audit')>()), audit: auditMock }))
vi.mock('@/lib/vdi/guard', async (io) => {
  const real = await io<typeof import('@/lib/vdi/guard')>()
  return { ...real, requireVdiManage: async () => ({ denied: null, user: access.user }) }
})

const portals = await import('../portals/route')

const ed = generateKeyPairSync('ed25519')
const spki = ed.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const priv = ed.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

beforeEach(async () => {
  auditMock.mockClear()
  await resetVdi()
  await prismaTest.vdiPortal.deleteMany({})
})

describe('withAudit on POST /api/v1/vdi/portals', () => {
  it('never journals a submitted key, refused or accepted', async () => {
    const post = (body: Record<string, unknown>) => callRoute(portals.POST as any, { body, headers: { 'content-length': String(JSON.stringify(body).length) } })
    const refused = await post({ name: 'hq', publicKey: priv, allowedCidrs: ['10.0.0.0/24'] })
    expect(refused.status).toBe(400)
    const ok = await post({ name: 'hq', publicKey: spki, allowedCidrs: ['10.0.0.0/24'] })
    expect(ok.status).toBe(201)
    expect(auditMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    const text = JSON.stringify(auditMock.mock.calls)
    expect(text).not.toMatch(/BEGIN|PRIVATE/)
    expect(text).toContain('[redacted]')
  })
})
