/** The licence exceeded for long, or ended: no pool is created nor grown, and all the rest goes on. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, guests, pool, resetVdi } from './vdiFixtures'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: async () => 'a' }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/vdi/guard', async io => ({ ...(await io<typeof import('@/lib/vdi/guard')>()), requireVdiManage: async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user }) }))
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: async () => guests, readNodeCapacities: async () => null }))
vi.mock('@/lib/vdi/templateOs', async io => ({ ...(await io<typeof import('@/lib/vdi/templateOs')>()), templateOs: async () => ({ type: 'windows', name: null }) }))

const { _impl } = await import('@/lib/auth/requireEnterprise')
const pools = await import('../pools/route')
const onePool = await import('../pools/[poolId]/route')
const licence = await import('../licence/route')

const held = (until: string, quantity = 50) => vi.spyOn(_impl, 'getServerLicense').mockResolvedValue({
  enterprise: true, edition: 'enterprise', licensed: true, expired: false, features: [], options: ['vdi'], optionTerms: { vdi: { quantity, until } }, resolved: true,
})
const patch = (body: Record<string, string | number | boolean>) => callRoute(onePool.PATCH, { params: { poolId: 'p1' }, body })
const newPool = { name: 'new', connectionId: 'c1', templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-new-{n}', minSize: 1, maxSize: 2, spareCount: 0, desktopNetworks: ['10.42.0.224/27'] }

beforeEach(async () => {
  await resetVdi()
  await prismaTest.licenseUsageDay.deleteMany({})
})
afterEach(() => { vi.restoreAllMocks() })

describe('an ended licence', () => {
  it('refuses a new pool and a larger one, and lets all the rest of a pool change', async () => {
    held('2020-01-01T00:00:00Z')
    await pool({ maxSize: 3, minSize: 1 })
    for (const res of [await callRoute(pools.POST, { body: newPool }), await patch({ maxSize: 4 }), await patch({ maxSize: 4, name: 'other' }), await patch({ minSize: 2 }), await patch({ spareCount: 2 })]) {
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'licence_ended' })
    }
    expect((await patch({ maxSize: 3, name: 'renamed', enabled: false })).status).toBe(200)
    expect((await patch({ maxSize: 2 })).status).toBe(200)
    expect(await prismaTest.vdiPool.findMany({ select: { name: true, maxSize: true } })).toEqual([{ name: 'renamed', maxSize: 2 }])
  })
  it('is not what an exceeded one says', async () => {
    held('2099-01-01T00:00:00Z', 1)
    await prismaTest.licenseUsageDay.createMany({ data: Array.from({ length: 10 }, (_, i) => ({ kind: 'vdi', scope: '', day: new Date(Date.now() - i * 86_400_000), peak: 2, licensed: 1 })) })
    const res = await callRoute(pools.POST, { body: newPool })
    expect([res.status, await res.json()]).toEqual([403, { error: 'licence_over' }])
  })
  it('refuses nothing in its thirty days of grace', async () => {
    held(new Date(Date.now() - 29 * 86_400_000).toISOString())
    await pool({ maxSize: 3, desktopNetworks: ['10.42.0.224/27'] })
    expect((await patch({ maxSize: 4 })).status).toBe(200)
    expect((await callRoute(pools.POST, { body: newPool })).status).toBe(201)
  })
})

describe('GET /api/v1/vdi/licence', () => {
  it('gives the figures to the provider, and to a tenant only whether it is exceeded', async () => {
    held('2099-01-01T00:00:00Z', 1)
    expect((await (await callRoute(licence.GET)).json()).data).toMatchObject({ provider: true, licensed: 1, now: 0, level: 'ok', term: 'running', growthRefused: null })
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect(await (await callRoute(licence.GET)).json()).toEqual({ data: { provider: false, over: false } })
  })
  it('answers nothing when nothing says what is held, and refuses who may not manage the VDI', async () => {
    vi.spyOn(_impl, 'getServerLicense').mockResolvedValue({ enterprise: false, edition: 'community', licensed: false, expired: false, features: [], options: [], resolved: false })
    expect(await (await callRoute(licence.GET)).json()).toEqual({ data: null })
    access.denied = new Response(null, { status: 403 })
    expect((await callRoute(licence.GET)).status).toBe(403)
  })
})
