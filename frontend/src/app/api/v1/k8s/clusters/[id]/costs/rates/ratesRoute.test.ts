import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const getWithCredMock = vi.fn()
const getRates = vi.fn()
const saveRates = vi.fn()
const deleteRates = vi.fn()
const nodesMock = vi.fn()
const inventoriesMock = vi.fn()
const rbacMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' }, getRBACContext: () => rbacMock() }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId, credentialVersion: a.credentialVersion }) }))
vi.mock('@/lib/k8s/costs/ratesRepo', () => ({
  getClusterRates: (...a: any[]) => getRates(...a),
  saveClusterRates: (...a: any[]) => saveRates(...a),
  deleteClusterRates: (...a: any[]) => deleteRates(...a),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesClusterNode: { findMany: (...a: any[]) => nodesMock(...a) } } }))
vi.mock('@/lib/cache/inventoryCache', () => ({ getTenantInventoriesFromCache: (...a: any[]) => inventoriesMock(...a) }))

const route = () => import('./route')
const put = async (body: Record<string, unknown>) => callRoute((await route()).PUT, { method: 'PUT', body: body as any, params: { id: 'c1' } })

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  getRates.mockReset().mockResolvedValue(null)
  saveRates.mockReset().mockImplementation(async (_t, _c, rates, basis, by) => ({ ...rates, basis, updatedBy: by }))
  deleteRates.mockReset().mockResolvedValue(true)
  nodesMock.mockReset().mockResolvedValue([{ connectionId: 'conn1', vmid: 101 }])
  inventoriesMock.mockReset().mockReturnValue([{ clusters: [{ id: 'conn1', nodes: [{ node: 'pve1', maxcpu: 8, maxmem: 24 * 2 ** 30, guests: [{ vmid: 101 }] }] }] }])
  rbacMock.mockReset().mockResolvedValue({ principal: { userEmail: 'admin@example.com' } })
})

describe('cost rates routes', () => {
  it('reads the prices and the capacity of the hosts running the cluster, with k8s.view', async () => {
    const res = await callRoute((await route()).GET, { params: { id: 'c1' } })
    expect(await readJson(res)).toEqual({ rates: null, capacity: { hosts: 1, vcpus: 8, ramGib: 24 } })
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    expect(inventoriesMock).toHaveBeenCalledWith('t1')
    expect(nodesMock).toHaveBeenCalledWith({ where: { clusterId: 'c1' }, select: { connectionId: true, vmid: true } })
  })
  it('saves prices from a server with k8s.manage, naming who set them', async () => {
    const res = await put({ currency: 'EUR', basis: { serverMonthly: 730, cpuShare: 0.5, vcpus: 1, ramGib: 1 } })
    expect(res.status).toBe(200)
    expect(permMock).toHaveBeenCalledWith('k8s.manage')
    expect(saveRates).toHaveBeenCalledWith('t1', 'c1', { currency: 'EUR', cpu: 0.5, ram: 0.5, storage: 0 }, { serverMonthly: 730, cpuShare: 0.5, vcpus: 1, ramGib: 1 }, 'admin@example.com')
    rbacMock.mockResolvedValue({ principal: { tokenId: 'tok1' } })
    await put({ currency: 'USD', cpu: 1, ram: 1, storage: 0 })
    expect(saveRates.mock.calls[1][4]).toBe('API token tok1')
  })
  it('refuses invalid prices before anything else, and stops at k8s.manage', async () => {
    expect((await put({ currency: 'EUR', cpu: -1, ram: 0, storage: 0 })).status).toBe(400)
    expect(permMock).not.toHaveBeenCalled()
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await put({ currency: 'EUR', cpu: 1, ram: 1, storage: 0 })).status).toBe(403)
    expect(saveRates).not.toHaveBeenCalled()
  })
  it('resets to OpenCost prices, 404 when none were set', async () => {
    expect((await callRoute((await route()).DELETE, { method: 'DELETE', params: { id: 'c1' } })).status).toBe(200)
    deleteRates.mockResolvedValue(false)
    expect((await callRoute((await route()).DELETE, { method: 'DELETE', params: { id: 'c1' } })).status).toBe(404)
  })
})
