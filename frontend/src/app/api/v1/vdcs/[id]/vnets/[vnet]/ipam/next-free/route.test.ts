import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const { checkPermissionMock, resolveVnetTenantMock, resolveScopeTenantMock, vdcVnetFindManyMock } = vi.hoisted(() => ({
  checkPermissionMock: vi.fn(),
  resolveVnetTenantMock: vi.fn(),
  resolveScopeTenantMock: vi.fn(),
  vdcVnetFindManyMock: vi.fn(),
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
vi.mock('@/lib/db/prisma', () => ({ prisma: { vdcVnet: { findMany: (...a: any[]) => vdcVnetFindManyMock(...a) } } }))
vi.mock('@/lib/vdc/ipam', () => ({ listAllocationsForSubnet: vi.fn(async () => []) }))
vi.mock('@/lib/vdc/ipamScan', () => ({ scanUsedIpsForSubnet: vi.fn(), scannedToIntSet: vi.fn(() => new Set()) }))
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
