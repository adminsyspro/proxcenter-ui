import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const { checkPermissionMock, resolveVnetTenantMock, resolveScopeTenantMock, vdcVnetFindManyMock, connectionFindUniqueMock, listAllocationsMock, scanMock } = vi.hoisted(() => ({
  checkPermissionMock: vi.fn(),
  resolveVnetTenantMock: vi.fn(),
  resolveScopeTenantMock: vi.fn(),
  vdcVnetFindManyMock: vi.fn(),
  connectionFindUniqueMock: vi.fn(),
  listAllocationsMock: vi.fn(),
  scanMock: vi.fn(),
}))

// API token guard: pass-through, these tests drive the session path (token
// paths: routeGuard.test.ts, tenancyTokenScope.test.ts).
vi.mock("@/lib/api-tokens/routeGuard", () => ({ withPublicApiGuard: (_entryId: string, handler: any) => handler }))
vi.mock('@/lib/rbac', () => ({ checkPermission: (...a: any[]) => checkPermissionMock(...a), PERMISSIONS: { SDN_VNET_VIEW: 'sdn.vnet.view' } }))
vi.mock('@/lib/vdc/vnetPermission', () => ({
  checkVnetReadForCaller: (_p: unknown, _id: string, perm: string) => checkPermissionMock(perm),
  resolveVnetTenant: (...a: any[]) => resolveVnetTenantMock(...a),
}))
vi.mock('@/lib/vdc/providerTarget', () => ({ resolveScopeTenant: (...a: any[]) => resolveScopeTenantMock(...a) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: {
  vdcVnet: { findMany: (...a: any[]) => vdcVnetFindManyMock(...a) },
  connection: { findUnique: (...a: any[]) => connectionFindUniqueMock(...a) },
} }))
vi.mock('@/lib/vdc/ipam', () => ({ listAllocationsForSubnet: (...a: any[]) => listAllocationsMock(...a) }))
vi.mock('@/lib/vdc/ipamScan', async (io) => ({
  scannedToIntSet: (await io<typeof import('@/lib/vdc/ipamScan')>()).scannedToIntSet,
  scanUsedIpsForSubnet: (...a: any[]) => scanMock(...a),
}))
vi.mock('@/lib/vdc/sdn', () => ({ generatePveMacAddress: () => 'BC:24:11:00:00:01' }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: vi.fn() }))

const PARAMS = { id: 'vdc-t', vnet: 'web' }
const target = (vdcId: string) => ({ vdcId, tenantId: 'tenant-acme', connectionId: 'conn-1' })

async function get(searchParams?: Record<string, string>) {
  const GET = (await import('./route')).GET as Parameters<typeof callRoute>[0]
  return callRoute(GET, { params: PARAMS, searchParams })
}

beforeEach(() => {
  checkPermissionMock.mockReset().mockResolvedValue(null)
  resolveVnetTenantMock.mockReset().mockResolvedValue('tenant-caller')
  vdcVnetFindManyMock.mockReset().mockResolvedValue([])
  connectionFindUniqueMock.mockReset().mockResolvedValue({ tenantId: 'default' })
  listAllocationsMock.mockReset().mockResolvedValue([])
  scanMock.mockReset().mockResolvedValue([])
  resolveScopeTenantMock.mockReset().mockImplementation(async (_req: any, _id: any, current: () => Promise<string>) => ({ ok: true, tenantId: await current(), target: null }))
})

describe('GET vnets/[vnet]/ipam/next-free: provider target (roadmap#65)', () => {
  it('queries the vnet under the caller tenant without a target', async () => {
    const res = await get()
    expect(res.status).toBe(404)
    expect(resolveScopeTenantMock.mock.calls[0]?.[1]).toBeNull()
    expect(vdcVnetFindManyMock.mock.calls[0]?.[0].where).toEqual({ vdcId: 'vdc-t', vdc: { tenantId: 'tenant-caller' }, OR: [{ displayName: 'web' }, { pveName: 'web' }, { id: 'web' }] })
  })

  it('queries the vnet under the tenant that owns the vDC for a provider caller without a target (#1404)', async () => {
    resolveVnetTenantMock.mockResolvedValue('tenant-owner')
    await get()
    expect(resolveVnetTenantMock).toHaveBeenCalledWith('vdc-t')
    expect(vdcVnetFindManyMock.mock.calls[0]?.[0].where).toEqual({ vdcId: 'vdc-t', vdc: { tenantId: 'tenant-owner' }, OR: [{ displayName: 'web' }, { pveName: 'web' }, { id: 'web' }] })
  })

  it('queries the vnet under the target tenant when the target is the path vDC', async () => {
    resolveScopeTenantMock.mockResolvedValue({ ok: true, tenantId: 'tenant-acme', target: target('vdc-t') })
    await get({ targetVdcId: 'vdc-t' })
    expect(vdcVnetFindManyMock.mock.calls[0]?.[0].where).toEqual({ vdcId: 'vdc-t', vdc: { tenantId: 'tenant-acme' }, OR: [{ displayName: 'web' }, { pveName: 'web' }, { id: 'web' }] })
  })

  it('404 when the target is not the vDC of the path, before any vnet lookup', async () => {
    resolveScopeTenantMock.mockResolvedValue({ ok: true, tenantId: 'tenant-acme', target: target('vdc-other') })
    const res = await get({ targetVdcId: 'vdc-other' })
    expect(res.status).toBe(404)
    expect(vdcVnetFindManyMock).not.toHaveBeenCalled()
  })

  it('propagates the refusal of the guard', async () => {
    resolveScopeTenantMock.mockResolvedValue({ ok: false, response: Response.json({ error: 'nope' }, { status: 403 }) })
    const res = await get({ targetVdcId: 'vdc-t' })
    expect(res.status).toBe(403)
    expect(vdcVnetFindManyMock).not.toHaveBeenCalled()
  })
})

describe('GET vnets/[vnet]/ipam/next-free: the address it suggests', () => {
  const lan = (cidr = '10.15.15.0/24', gateway = '10.15.15.254', dnsServers: string | null = '1.1.1.1, 9.9.9.9') => ({
    id: 'vnet-1', displayName: 'web', pveName: 'v6bc065f',
    subnet: { id: 'sub-1', cidr, gateway, dnsServers },
    vdc: { connectionId: 'conn-1', pvePoolName: 'vdc-pool' },
    tenantNetworkMember: null,
  })

  it('skips the IPAM rows, the addresses used in the vDC pool and the gateway', async () => {
    vdcVnetFindManyMock.mockResolvedValue([lan('10.15.15.0/29', '10.15.15.1')])
    listAllocationsMock.mockResolvedValue([{ ipInt: 0x0a0f0f02 }])
    scanMock.mockResolvedValue([{ ip: '10.15.15.3', vmid: 106, mac: null }])

    const res = await get()

    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      ip: '10.15.15.4', cidr: '10.15.15.0/29', prefix: 29, gateway: '10.15.15.1',
      dnsServers: ['1.1.1.1', '9.9.9.9'], suggestedMac: 'BC:24:11:00:00:01',
    })
    expect(scanMock).toHaveBeenCalledWith(expect.objectContaining({ vdcPoolName: 'vdc-pool', vnetPveName: 'v6bc065f', subnetId: 'sub-1' }))
  })

  it('falls back to the IPAM view when the pool scan fails, and when the connection row is gone', async () => {
    vdcVnetFindManyMock.mockResolvedValue([lan('10.15.15.0/24', '10.15.15.254', null)])
    scanMock.mockRejectedValue(new Error('unreachable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const first = await (await get()).json()
    connectionFindUniqueMock.mockResolvedValue(null)
    const second = await (await get()).json()

    expect(first.data).toMatchObject({ ip: '10.15.15.1', dnsServers: [] })
    expect(second.data.ip).toBe('10.15.15.1')
    expect(scanMock).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('409 when every address of the subnet is taken', async () => {
    vdcVnetFindManyMock.mockResolvedValue([lan('10.15.15.0/30', '10.15.15.1')])
    listAllocationsMock.mockResolvedValue([{ ipInt: 0x0a0f0f02 }])

    expect((await get()).status).toBe(409)
  })

  it('500 on a subnet whose CIDR cannot be parsed', async () => {
    vdcVnetFindManyMock.mockResolvedValue([lan('not-a-cidr')])

    expect((await get()).status).toBe(500)
  })

  it('500 with the message when the allocations cannot be listed', async () => {
    vdcVnetFindManyMock.mockResolvedValue([lan()])
    listAllocationsMock.mockRejectedValue(new Error('db down'))

    const res = await get()
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('db down')
  })
})
