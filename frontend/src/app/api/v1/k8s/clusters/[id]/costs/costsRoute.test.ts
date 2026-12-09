import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const getWithCredMock = vi.fn()
const costsMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId, credentialVersion: a.credentialVersion }) }))
vi.mock('@/lib/k8s/server/costs', () => ({ getCosts: (...a: any[]) => costsMock(...a) }))
const ratesMock = vi.fn()
vi.mock('@/lib/k8s/costs/ratesRepo', () => ({ getClusterRates: (...a: any[]) => ratesMock(...a) }))

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  costsMock.mockReset().mockResolvedValue({ ok: true, value: { total: 2, rows: [] } })
  ratesMock.mockReset().mockResolvedValue(null)
})

describe('GET costs', () => {
  it('reads 7 days by namespace by default, with k8s.view', async () => {
    const res = await callRoute((await import('./route')).GET, { params: { id: 'c1' } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ total: 2, rows: [] })
    expect(costsMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 }, '7d', 'namespace', null)
    expect(permMock).toHaveBeenCalledWith('k8s.view')
  })
  it('passes a chosen window and grouping, refuses unknown ones', async () => {
    const route = await import('./route')
    await callRoute(route.GET, { params: { id: 'c1' }, searchParams: { window: '30d', aggregate: 'controller' } })
    expect(costsMock).toHaveBeenLastCalledWith(expect.anything(), '30d', 'controller', null)
    ratesMock.mockResolvedValue({ currency: 'EUR', cpu: 1, ram: 1, storage: 0 })
    await callRoute(route.GET, { params: { id: 'c1' } })
    expect(costsMock).toHaveBeenLastCalledWith(expect.anything(), '7d', 'namespace', { currency: 'EUR', cpu: 1, ram: 1, storage: 0 })
    expect(ratesMock).toHaveBeenLastCalledWith('t1', 'c1')
    expect((await callRoute(route.GET, { params: { id: 'c1' }, searchParams: { window: '1y' } })).status).toBe(400)
    expect((await callRoute(route.GET, { params: { id: 'c1' }, searchParams: { aggregate: 'pod' } })).status).toBe(400)
  })
  it('answers 404 without OpenCost and stops at the permission', async () => {
    costsMock.mockResolvedValue({ ok: false, errorCode: 'not_found' })
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' } })).status).toBe(404)
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' } })).status).toBe(403)
  })
})
