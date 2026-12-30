/**
 * Portal login message and support contact: PATCH /api/v1/vdi/portals/{id}
 * stores them, bounds them and refuses a support URL that is not https.
 */
import { generateKeyPairSync } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, resetVdi } from './vdiFixtures'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', async (io) => ({ ...(await io<typeof import('@/lib/audit')>()), audit: vi.fn(async () => 'a') }))
vi.mock('@/lib/vdi/guard', async (io) => {
  const real = await io<typeof import('@/lib/vdi/guard')>()
  return { ...real, requireVdiManage: async () => ({ denied: null, user: access.user }) }
})

const portalRoute = await import('../portals/[portalId]/route')
const listRoute = await import('../portals/route')

const spki = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()

beforeEach(async () => {
  await resetVdi()
  await prismaTest.vdiPortal.deleteMany({})
  await prismaTest.vdiPortal.create({ data: { id: 'p1', name: 'hq', publicKey: spki } })
})

const patch = (body: Record<string, unknown>) => callRoute(portalRoute.PATCH as any, { method: 'PATCH', params: { portalId: 'p1' }, body })

describe('PATCH /api/v1/vdi/portals/{id}: login message and support contact', () => {
  it('stores the three fields and returns them in the view and in the list', async () => {
    const body = { loginMessage: 'Maintenance on Sunday.\nSorry.', supportText: 'IT desk, ext. 1234', supportUrl: 'https://help.example.com/vdi' }
    const res = await patch(body)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject(body)
    const row = await prismaTest.vdiPortal.findUniqueOrThrow({ where: { id: 'p1' } })
    expect(row).toMatchObject(body)
    const list = await (await callRoute(listRoute.GET as any, {})).json()
    expect(list.data[0]).toMatchObject(body)
  })

  it('clears a field with null or an empty string', async () => {
    await patch({ loginMessage: 'x', supportText: 'y', supportUrl: 'https://a.example' })
    const res = await patch({ loginMessage: null, supportText: '  ', supportUrl: '' })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ loginMessage: null, supportText: null, supportUrl: null })
  })

  it('accepts the limits and refuses what is over them', async () => {
    expect((await patch({ loginMessage: 'm'.repeat(1000), supportText: 's'.repeat(200) })).status).toBe(200)
    for (const bad of [{ loginMessage: 'm'.repeat(1001) }, { supportText: 's'.repeat(201) }, { supportUrl: `https://a.example/${'u'.repeat(2048)}` }]) {
      const res = await patch(bad)
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('invalid_input')
    }
  })

  it('refuses a support URL that is not https', async () => {
    for (const url of ['http://help.example.com', 'javascript:alert(1)', 'ftp://x.example', 'help.example.com', 'https://', 'https://user:pw@help.example.com', 'https://user@help.example.com']) {
      const res = await patch({ supportUrl: url })
      expect(res.status, url).toBe(400)
      expect((await res.json()).error).toBe('invalid_input')
    }
  })
})
