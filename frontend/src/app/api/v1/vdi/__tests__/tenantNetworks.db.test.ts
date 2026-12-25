/**
 * roadmap#285: the networks the provider lets each tenant put its RDP desktops
 * in. The provider's alone to read and write.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, grant, noRights, pool, resetVdi } from './vdiFixtures'

const auditMock = vi.hoisted(() => vi.fn(async () => 'a'))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/auth/principal', async () => ({ getPrincipal: (await import('./vdiFixtures')).principal }))
vi.mock('@/lib/vdi/guard', async (io) => {
  const real = await io<typeof import('@/lib/vdi/guard')>()
  const gate = async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user })
  return { ...real, requireVdiManage: gate }
})

const route = await import('../tenant-networks/route')

const put = async (body: unknown) => {
  const res = await callRoute(route.PUT as any, { method: 'PUT', body: body as any })
  return { status: res.status, json: await res.json() }
}
const get = async () => {
  const res = await callRoute(route.GET as any)
  return { status: res.status, json: await res.json() }
}
const stored = async () => (await prismaTest.vdiTenantNetworks.findUnique({ where: { tenantId: 'msp' } }))?.networks

beforeEach(async () => {
  auditMock.mockClear()
  await resetVdi()
  await noRights()
  await grant(['vdi.manage'])
})

describe('/api/v1/vdi/tenant-networks', () => {
  it('lists every tenant but the provider, with its networks', async () => {
    const before = (await get()).json.data
    expect(before.find((t: any) => t.tenantId === 'msp')).toEqual({ tenantId: 'msp', name: 'MSP', networks: [], updatedAt: null })
    expect(before.map((t: any) => t.tenantId)).not.toContain('default')
  })

  it.each([['vm', 'c1:pve1:qemu:100'], ['node', 'c1:pve1'], ['connection', 'c1']])('refuses vdi.manage on a %s only: the networks are of whole tenants', async (scope, target) => {
    await put({ tenantId: 'msp', networks: ['10.7.0.0/24'] })
    await noRights()
    await grant(['vdi.manage'], scope, target)
    expect(await get()).toEqual({ status: 403, json: { error: 'forbidden' } })
    expect(await put({ tenantId: 'msp', networks: ['0.0.0.0/1'] })).toEqual({ status: 403, json: { error: 'forbidden' } })
    expect(await stored()).toEqual(['10.7.0.0/24'])
  })

  it('stores the networks normalised and journals what they were and are', async () => {
    const r = await put({ tenantId: 'msp', networks: ['10.7.0.9/24', '10.7.0.0/24', '2001:db8:1::5/64'] })
    expect(r.status).toBe(200)
    expect(r.json.data).toMatchObject({ tenantId: 'msp', name: 'MSP', networks: ['10.7.0.0/24', '2001:db8:1::/64'], warnings: [], outsidePools: [] })
    expect(await stored()).toEqual(['10.7.0.0/24', '2001:db8:1::/64'])
    await put({ tenantId: 'msp', networks: [] })
    expect(await stored()).toEqual([])
    expect(auditMock).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'vdi.tenant_networks.update', category: 'vdi', resourceId: 'msp', resourceName: 'MSP',
      details: { before: ['10.7.0.0/24', '2001:db8:1::/64'], after: [] },
    }))
  })

  it.each([
    ['network_invalid', ['10.7.0.0']],
    ['network_too_wide', ['10.0.0.0/8']],
    ['network_too_wide', ['::ffff:10.0.0.0/104']],
    ['network_too_wide', ['2001:db8::/47']],
  ])('refuses with %s for %j', async (error, networks) => {
    expect(await put({ tenantId: 'msp', networks })).toEqual({ status: 400, json: { error } })
    expect(await stored()).toBeUndefined()
  })

  it('takes at most 16 networks, and nothing else', async () => {
    const networks = (n: number) => Array.from({ length: n }, (_, i) => `10.7.${i}.0/24`)
    expect((await put({ tenantId: 'msp', networks: networks(16) })).status).toBe(200)
    expect((await put({ tenantId: 'msp', networks: networks(17) })).status).toBe(400)
    expect((await put({ tenantId: 'msp' })).status).toBe(400)
    expect((await put({ tenantId: 'msp', networks: [], extra: 1 })).status).toBe(400)
  })

  it.each(['default', 'nobody'])('has no list for %s', async (tenantId) => {
    expect(await put({ tenantId, networks: [] })).toEqual({ status: 404, json: { error: 'not_found' } })
  })

  it('names the RDP pools the new list leaves outside', async () => {
    const on = { tenantId: 'msp', vdcId: 'vdc-msp', templateVmid: 28700 }
    await pool({ ...on, id: 'in', name: 'in', protocols: ['rdp'], desktopNetworks: ['10.7.0.0/25'] })
    await pool({ ...on, id: 'out', name: 'out', protocols: ['rdp'], desktopNetworks: ['10.7.0.0/25', '10.8.0.0/24'] })
    await pool({ ...on, id: 'vnc', name: 'vnc', protocols: ['novnc'], desktopNetworks: ['10.8.0.0/24'] })
    await pool({ ...on, id: 'gone', name: 'gone', protocols: ['rdp'], desktopNetworks: ['10.8.0.0/24'], deletingAt: new Date() })
    await pool({ id: 'mine', name: 'mine', protocols: ['rdp'], desktopNetworks: ['10.8.0.0/24'] })
    const r = await put({ tenantId: 'msp', networks: ['10.7.0.0/24'] })
    expect(r.json.data).toMatchObject({ warnings: ['pools_outside_networks'], outsidePools: [{ id: 'out', name: 'out' }] })
  })

  it('is forbidden to a tenant, which changes nothing', async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    const forbidden = { status: 403, json: { error: 'forbidden' } }
    expect(await get()).toEqual(forbidden)
    expect(await put({ tenantId: 'msp', networks: ['10.0.0.0/16'] })).toEqual(forbidden)
    expect(await stored()).toBeUndefined()
    expect(auditMock).not.toHaveBeenCalled()
  })

  it('hands back the guard refusal', async () => {
    access.denied = Response.json({ error: 'feature_required' }, { status: 403 })
    expect((await put({ tenantId: 'msp', networks: [] })).status).toBe(403)
    access.denied = Response.json({ error: 'feature_required' }, { status: 403 })
    expect(await get()).toEqual({ status: 403, json: { error: 'feature_required' } })
  })
})
