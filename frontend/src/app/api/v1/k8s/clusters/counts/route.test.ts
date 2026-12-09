import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const listMock = vi.fn()
const getWithCredMock = vi.fn()
const countsMock = vi.fn()

vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: unknown[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: unknown[]) => permMock(...a), requireK8sSharedPermission: (...a: unknown[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: unknown[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({
  listClusters: (...a: unknown[]) => listMock(...a),
  getClusterWithCredential: (...a: unknown[]) => getWithCredMock(...a),
}))
vi.mock('@/lib/k8s/orchestrator', () => ({ fetchCounts: (...a: unknown[]) => countsMock(...a) }))

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  listMock.mockReset().mockResolvedValue([
    { id: 'a', healthState: 'healthy' },
    { id: 'b', healthState: 'unreachable' },
    { id: 'c', healthState: 'auth_failed' },
  ])
  getWithCredMock.mockReset().mockImplementation(async (_t: string, id: string) => ({ row: { id, credentialVersion: 2 }, credential: { apiServerUrl: 'https://x' } }))
  countsMock.mockReset().mockResolvedValue({ nodes: 2, pods: 22 })
})

describe('GET /api/v1/k8s/clusters/counts', () => {
  it('counts the nodes and pods of each cluster that answers, and skips the others', async () => {
    const { GET } = await import('./route')
    const res = await callRoute(GET, {})
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ counts: { a: { nodes: 2, pods: 22 }, b: { nodes: null, pods: null }, c: { nodes: null, pods: null } } })
    expect(countsMock).toHaveBeenCalledTimes(1)
    expect(countsMock).toHaveBeenCalledWith(expect.objectContaining({ clusterId: 'a', credentialVersion: 2 }))
    expect(listMock).toHaveBeenCalledWith('t1')
  })

  it('is refused without the view permission', async () => {
    permMock.mockResolvedValue(new Response('no', { status: 403 }))
    const { GET } = await import('./route')
    expect((await callRoute(GET, {})).status).toBe(403)
    expect(countsMock).not.toHaveBeenCalled()
  })

  it('stays inside the tenant', async () => {
    tenantMock.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    const { GET } = await import('./route')
    expect((await callRoute(GET, {})).status).toBe(403)
    expect(listMock).not.toHaveBeenCalled()
  })
})
