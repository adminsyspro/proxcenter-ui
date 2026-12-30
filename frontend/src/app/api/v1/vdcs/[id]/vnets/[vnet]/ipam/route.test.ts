import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const h = vi.hoisted(() => ({
  checkVnetReadForCaller: vi.fn(),
  resolveVnetTenant: vi.fn(),
  vnetFindMany: vi.fn(),
  connectionFindUnique: vi.fn(),
  listAllocations: vi.fn(),
  getConnectionById: vi.fn(),
  pveFetch: vi.fn(),
}))

// API token guard: pass-through (token paths: vnetTokenScope.test.ts).
vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_entryId: string, handler: any) => handler }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { SDN_VNET_VIEW: 'sdn.vnet.view' } }))
vi.mock('@/lib/vdc/vnetPermission', () => ({
  checkVnetReadForCaller: (...a: unknown[]) => h.checkVnetReadForCaller(...a),
  resolveVnetTenant: (...a: unknown[]) => h.resolveVnetTenant(...a),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: {
  vdcVnet: { findMany: (...a: unknown[]) => h.vnetFindMany(...a) },
  connection: { findUnique: (...a: unknown[]) => h.connectionFindUnique(...a) },
} }))
vi.mock('@/lib/vdc/ipam', () => ({ listAllocationsForSubnet: (...a: unknown[]) => h.listAllocations(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: unknown[]) => h.getConnectionById(...a) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => h.pveFetch(...a) }))

async function get() {
  const GET = (await import('./route')).GET as Parameters<typeof callRoute>[0]
  return callRoute(GET, { params: { id: 'vdc-t', vnet: 'web' } })
}

beforeEach(() => {
  vi.clearAllMocks()
  h.checkVnetReadForCaller.mockResolvedValue(null)
  h.resolveVnetTenant.mockResolvedValue('tenant-caller')
  h.vnetFindMany.mockResolvedValue([])
  h.connectionFindUnique.mockResolvedValue({ tenantId: 'default' })
  h.listAllocations.mockResolvedValue([])
  h.getConnectionById.mockResolvedValue({ id: 'conn-1' })
  h.pveFetch.mockResolvedValue([])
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

describe('GET vnets/[vnet]/ipam: allocations and usage', () => {
  const lan = {
    id: 'vnet-1', displayName: 'web', pveName: 'v6bc065f',
    subnet: { id: 'sub-1', cidr: '10.15.15.0/24', gateway: '10.15.15.254' },
    vdc: { connectionId: 'conn-1' },
    tenantNetworkMember: null,
  }
  const allocation = (ip: string, vmid: number | null) => ({ id: `a-${ip}`, ip, ipInt: 0, mac: 'BC:24:11:00:00:01', vmid, hostname: 'vm', createdAt: new Date('2026-12-19T08:00:00Z') })

  it('lists the allocations with the live state of their guest and the usage of the subnet', async () => {
    h.vnetFindMany.mockResolvedValue([lan])
    h.listAllocations.mockResolvedValue([allocation('10.15.15.2', 107), allocation('10.15.15.3', null)])
    h.pveFetch.mockResolvedValue([{ vmid: '107', name: 'rocky', node: 'pve1', status: 'running', type: 'qemu' }, { vmid: 'x' }])

    const res = await get()

    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ subnetId: 'sub-1', cidr: '10.15.15.0/24', usable: 253, used: 2 })
    expect(data.allocations[0].vm).toEqual({ name: 'rocky', node: 'pve1', status: 'running', type: 'qemu' })
    expect(data.allocations[1].vm).toBeNull()
    expect(h.getConnectionById).toHaveBeenCalledWith('conn-1', 'default')
  })

  it('lists the shared pool of a stretched tenant network', async () => {
    h.vnetFindMany.mockResolvedValue([{ ...lan, tenantNetworkMember: { tenantNetwork: { subnet: { id: 'shared-sub' } } } }])

    const { data } = await (await get()).json()

    expect(h.listAllocations).toHaveBeenCalledWith('shared-sub')
    expect(data.subnetId).toBe('shared-sub')
  })

  it('still answers the allocations when Proxmox cannot be read, and counts a gateway outside the range', async () => {
    h.vnetFindMany.mockResolvedValue([{ ...lan, subnet: { ...lan.subnet, gateway: '10.99.0.1' } }])
    h.listAllocations.mockResolvedValue([allocation('10.15.15.2', 107)])
    h.pveFetch.mockRejectedValue(new Error('unreachable'))

    const { data } = await (await get()).json()

    expect(data).toMatchObject({ usable: 254, used: 1 })
    expect(data.allocations[0].vm).toBeNull()
  })

  it('skips the live state when the connection row is gone', async () => {
    h.vnetFindMany.mockResolvedValue([lan])
    h.connectionFindUnique.mockResolvedValue(null)

    expect((await get()).status).toBe(200)
    expect(h.pveFetch).not.toHaveBeenCalled()
  })

  it('404 for a pure L2 network, which has no IPAM', async () => {
    h.vnetFindMany.mockResolvedValue([{ ...lan, subnet: null }])

    expect((await get()).status).toBe(404)
  })

  it('500 when the allocations cannot be listed', async () => {
    h.vnetFindMany.mockResolvedValue([lan])
    h.listAllocations.mockRejectedValue(new Error('db down'))

    const res = await get()
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('db down')
  })
})
