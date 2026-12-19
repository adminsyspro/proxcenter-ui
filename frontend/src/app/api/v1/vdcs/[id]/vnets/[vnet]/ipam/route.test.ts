import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const h = vi.hoisted(() => ({
  checkVnetReadForCaller: vi.fn(),
  resolveVnetTenant: vi.fn(),
  vnetFindMany: vi.fn(),
}))

// API token guard: pass-through (token paths: vnetTokenScope.test.ts).
vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_entryId: string, handler: any) => handler }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { SDN_VNET_VIEW: 'sdn.vnet.view' } }))
vi.mock('@/lib/vdc/vnetPermission', () => ({
  checkVnetReadForCaller: (...a: unknown[]) => h.checkVnetReadForCaller(...a),
  resolveVnetTenant: (...a: unknown[]) => h.resolveVnetTenant(...a),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { vdcVnet: { findMany: (...a: unknown[]) => h.vnetFindMany(...a) } } }))
vi.mock('@/lib/vdc/ipam', () => ({ listAllocationsForSubnet: vi.fn(async () => []) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: vi.fn() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn() }))

async function get() {
  const GET = (await import('./route')).GET as Parameters<typeof callRoute>[0]
  return callRoute(GET, { params: { id: 'vdc-t', vnet: 'web' } })
}

beforeEach(() => {
  vi.clearAllMocks()
  h.checkVnetReadForCaller.mockResolvedValue(null)
  h.resolveVnetTenant.mockResolvedValue('tenant-caller')
  h.vnetFindMany.mockResolvedValue([])
})

describe('GET vnets/[vnet]/ipam: tenant of the lookup', () => {
  it('looks the VNet up in the caller tenant', async () => {
    const res = await get()

    expect(res.status).toBe(404)
    expect(h.vnetFindMany.mock.calls[0]?.[0].where).toEqual({ vdcId: 'vdc-t', vdc: { tenantId: 'tenant-caller' }, OR: [{ displayName: 'web' }, { pveName: 'web' }, { id: 'web' }] })
  })

  it('looks the VNet up in the tenant that owns the vDC for a provider caller (#1404)', async () => {
    h.resolveVnetTenant.mockResolvedValue('tenant-owner')

    await get()

    expect(h.resolveVnetTenant).toHaveBeenCalledWith('vdc-t')
    expect(h.vnetFindMany.mock.calls[0]?.[0].where).toEqual({ vdcId: 'vdc-t', vdc: { tenantId: 'tenant-owner' }, OR: [{ displayName: 'web' }, { pveName: 'web' }, { id: 'web' }] })
  })

  it('finds the VNet by its Proxmox name as well as by its display name', async () => {
    h.vnetFindMany.mockResolvedValue([{
      id: 'vnet-1', displayName: 'lan', pveName: 'v6bc065f',
      subnet: { id: 'sub-1', cidr: '10.15.15.0/24', gateway: '10.15.15.254' },
      vdc: { connectionId: 'conn-1' },
      tenantNetworkMember: null,
    }])
    const GET = (await import('./route')).GET as Parameters<typeof callRoute>[0]

    const res = await callRoute(GET, { params: { id: 'vdc-t', vnet: 'v6bc065f' } })

    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ subnetId: 'sub-1', cidr: '10.15.15.0/24' })
  })

  it('answers the refusal of the permission check before any lookup', async () => {
    h.checkVnetReadForCaller.mockResolvedValue(Response.json({ error: 'vDC not found' }, { status: 404 }))

    expect((await get()).status).toBe(404)
    expect(h.vnetFindMany).not.toHaveBeenCalled()
  })
})
