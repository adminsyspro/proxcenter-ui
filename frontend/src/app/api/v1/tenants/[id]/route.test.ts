import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const {
  updateTenantMock,
  deleteTenantMock,
  tenantClosedMock,
  requireProviderTenantMock,
  checkPermissionMock,
  tenantFindUniqueMock,
  findVmidRangeConflictMock,
} = vi.hoisted(() => ({
  updateTenantMock: vi.fn(),
  deleteTenantMock: vi.fn(),
  tenantClosedMock: vi.fn(),
  requireProviderTenantMock: vi.fn(),
  checkPermissionMock: vi.fn(),
  tenantFindUniqueMock: vi.fn(),
  findVmidRangeConflictMock: vi.fn(),
}))

// API token guard: pass-through, these tests drive the session path (token
// paths: routeGuard.test.ts, tenancyTokenScope.test.ts).
vi.mock("@/lib/api-tokens/routeGuard", () => ({ withPublicApiGuard: (_entryId: string, handler: any) => handler }))
vi.mock("@/lib/auth/actingUser", async () => (await import("@/__tests__/fixtures/actingUserFromNextAuth")).actingUserFromNextAuth())
vi.mock('@/lib/tenant', () => ({
  updateTenant: (...a: any[]) => updateTenantMock(...a),
  deleteTenant: (...a: any[]) => deleteTenantMock(...a),
  DEFAULT_TENANT_ID: 'default',
  requireProviderTenant: () => requireProviderTenantMock(),
}))
vi.mock('@/lib/tenant/vmidRange', async (io) => {
  const actual = await io<typeof import('@/lib/tenant/vmidRange')>()
  return { ...actual, findVmidRangeConflict: (...a: any[]) => findVmidRangeConflictMock(...a) }
})
vi.mock('@/lib/db/prisma', () => ({
  prisma: { vdc: { count: async () => 0 }, vdiPool: { findMany: async () => [] }, tenant: { findUnique: (...a: any[]) => tenantFindUniqueMock(...a) } },
}))
vi.mock('@/lib/rbac', () => ({
  checkPermission: () => checkPermissionMock(),
  PERMISSIONS: { ADMIN_TENANTS: 'admin.tenants' },
}))
vi.mock('next-auth', () => ({ getServerSession: async () => ({ user: { id: 'u1', email: 'u@x' } }) }))
vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))
vi.mock('@/lib/k8s/userAccess/hooks', () => ({ tenantClosed: (...a: unknown[]) => tenantClosedMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }))

beforeEach(() => {
  requireProviderTenantMock.mockReset().mockResolvedValue(null)
  checkPermissionMock.mockReset().mockResolvedValue(null)
  updateTenantMock.mockReset().mockResolvedValue({ id: 't1', name: 'Acme' })
  deleteTenantMock.mockReset().mockResolvedValue(true)
  tenantClosedMock.mockReset().mockResolvedValue({ checked: 0, failed: 0 })
  tenantFindUniqueMock.mockReset().mockResolvedValue({ operatingModel: 'msp' })
  findVmidRangeConflictMock.mockReset().mockResolvedValue(null)
})

describe('the kubectl accesses of a tenant', () => {
  const put = async (body: Record<string, unknown>) => callRoute((await import('./route')).PUT, { method: 'PUT', params: { id: 't1' }, body })
  const remove = async () => callRoute((await import('./route')).DELETE, { method: 'DELETE', params: { id: 't1' } })

  it('are taken back once it is suspended, and only then', async () => {
    await put({ name: 'Other' })
    await put({ enabled: true })
    expect(tenantClosedMock).not.toHaveBeenCalled()

    tenantClosedMock.mockImplementation(async () => { expect(updateTenantMock).toHaveBeenLastCalledWith('t1', { enabled: false }) })
    expect((await put({ enabled: false })).status).toBe(200)
    expect(tenantClosedMock).toHaveBeenCalledExactlyOnceWith('t1', 'tenant suspended')
  })

  it('are taken back once it is deleted', async () => {
    deleteTenantMock.mockResolvedValue(false)
    expect((await remove()).status).toBe(404)
    expect(tenantClosedMock).not.toHaveBeenCalled()

    deleteTenantMock.mockResolvedValue(true)
    expect((await remove()).status).toBe(200)
    expect(tenantClosedMock).toHaveBeenCalledExactlyOnceWith('t1', 'tenant deleted')
  })
})

describe('PUT /api/v1/tenants/[id] vmidRange', () => {
  it('accepts a valid range on an MSP tenant', async () => {
    const { PUT } = await import('./route')
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { id: 't1' },
      body: { vmidRangeStart: 100, vmidRangeEnd: 200 },
    })
    expect(res.status).toBe(200)
    expect(updateTenantMock).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({ vmidRangeStart: 100, vmidRangeEnd: 200 }),
    )
  })

  it('clears the range without an MSP/overlap check', async () => {
    const { PUT } = await import('./route')
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { id: 't1' },
      body: { vmidRangeStart: null, vmidRangeEnd: null },
    })
    expect(res.status).toBe(200)
    expect(tenantFindUniqueMock).not.toHaveBeenCalled()
    expect(findVmidRangeConflictMock).not.toHaveBeenCalled()
    expect(updateTenantMock).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({ vmidRangeStart: null, vmidRangeEnd: null }),
    )
  })

  it('accepts a range on an iaas (vDC) tenant', async () => {
    tenantFindUniqueMock.mockResolvedValue({ operatingModel: 'iaas' })
    const { PUT } = await import('./route')
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { id: 't1' },
      body: { vmidRangeStart: 100, vmidRangeEnd: 200 },
    })
    expect(res.status).toBe(200)
    expect(updateTenantMock).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({ vmidRangeStart: 100, vmidRangeEnd: 200 }),
    )
  })

  it('rejects a range on the provider tenant with 400', async () => {
    tenantFindUniqueMock.mockResolvedValue({ operatingModel: null })
    const { PUT } = await import('./route')
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { id: 'default' },
      body: { vmidRangeStart: 100, vmidRangeEnd: 200 },
    })
    expect(res.status).toBe(400)
    expect(updateTenantMock).not.toHaveBeenCalled()
  })

  it('rejects an overlapping range with 409', async () => {
    findVmidRangeConflictMock.mockResolvedValue({ id: 't2', name: 'Globex' })
    const { PUT } = await import('./route')
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { id: 't1' },
      body: { vmidRangeStart: 100, vmidRangeEnd: 200 },
    })
    expect(res.status).toBe(409)
    expect(updateTenantMock).not.toHaveBeenCalled()
  })

  it('rejects a one-sided range with 400', async () => {
    const { PUT } = await import('./route')
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { id: 't1' },
      body: { vmidRangeStart: 100 },
    })
    expect(res.status).toBe(400)
    expect(updateTenantMock).not.toHaveBeenCalled()
  })

  it('404s when the tenant disappears between the request and the range/MSP check', async () => {
    tenantFindUniqueMock.mockResolvedValue(null)
    const { PUT } = await import('./route')
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { id: 't1' },
      body: { vmidRangeStart: 100, vmidRangeEnd: 200 },
    })
    expect(res.status).toBe(404)
    expect(updateTenantMock).not.toHaveBeenCalled()
  })
})

describe('GET /api/v1/tenants/[id]', () => {
  it('returns operatingModel and both range fields alongside the existing fields', async () => {
    tenantFindUniqueMock.mockResolvedValue({
      id: 't1',
      slug: 'acme',
      name: 'Acme',
      description: null,
      enabled: true,
      settings: null,
      operatingModel: 'msp',
      vmidRangeStart: 100,
      vmidRangeEnd: 200,
      createdBy: 'u1',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    })
    const { GET } = await import('./route')
    const res = await callRoute(GET, { method: 'GET', params: { id: 't1' } })
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.data).toMatchObject({
      id: 't1',
      operatingModel: 'msp',
      vmidRangeStart: 100,
      vmidRangeEnd: 200,
    })
  })

  it('404s when the tenant does not exist', async () => {
    tenantFindUniqueMock.mockResolvedValue(null)
    const { GET } = await import('./route')
    const res = await callRoute(GET, { method: 'GET', params: { id: 'missing' } })
    expect(res.status).toBe(404)
  })
})
