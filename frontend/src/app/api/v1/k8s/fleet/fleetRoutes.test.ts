import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const listMock = vi.fn()
const problemsMock = vi.fn()
const summaryMock = vi.fn()
const searchMock = vi.fn()

vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: unknown[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: unknown[]) => permMock(...a), requireK8sSharedPermission: (...a: unknown[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: unknown[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ listClusters: (...a: unknown[]) => listMock(...a) }))
vi.mock('@/lib/k8s/fleet', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/k8s/fleet')>()),
  fetchFleetProblems: (...a: unknown[]) => problemsMock(...a),
  fetchFleetSummary: (...a: unknown[]) => summaryMock(...a),
  searchFleet: (...a: unknown[]) => searchMock(...a),
}))

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  listMock.mockReset().mockResolvedValue([{ id: 'a', name: 'lab' }, { id: 'b', name: 'ui' }])
  problemsMock.mockReset().mockResolvedValue({ ok: true, problems: [{ clusterId: 'a', key: 'pod/shop/web' }, { clusterId: 'zz', key: 'x' }] })
  summaryMock.mockReset().mockResolvedValue({ ok: true, clusters: [{ clusterId: 'b', critical: 1 }] })
  searchMock.mockReset().mockResolvedValue({ ok: true, objects: [{ clusterId: 'a', name: 'web-1' }], more: false })
})

const get = async (route: string, searchParams: Record<string, string> = {}) => {
  const { GET } = await import(`./${route}/route`)
  return callRoute(GET, { searchParams })
}

describe('fleet routes', () => {
  it('asks the orchestrator for the tenant clusters only, and names them', async () => {
    const res = await get('problems')
    expect(res.status).toBe(200)
    expect(problemsMock).toHaveBeenCalledWith(['a', 'b'])
    expect(listMock).toHaveBeenCalledWith('t1')
    // A row of a cluster the tenant does not own is dropped, whatever the orchestrator answered.
    expect(await readJson(res)).toEqual({ problems: [{ clusterId: 'a', key: 'pod/shop/web', clusterName: 'lab' }] })
    const sum = await readJson(await get('summary')) as { clusters: unknown[] }
    expect(sum.clusters).toEqual([{ clusterId: 'b', critical: 1, clusterName: 'ui' }])
  })

  it('needs the view permission and stays in the tenant', async () => {
    permMock.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await get('problems')).status).toBe(403)
    tenantMock.mockResolvedValueOnce({ ok: false, response: new Response('no', { status: 403 }) })
    expect((await get('summary')).status).toBe(403)
    expect(problemsMock).not.toHaveBeenCalled()
    expect(summaryMock).not.toHaveBeenCalled()
  })

  it('answers 502 when the orchestrator cannot be read', async () => {
    problemsMock.mockResolvedValueOnce({ ok: false, problems: [] })
    expect((await get('problems')).status).toBe(502)
  })

  it('searches from 2 characters, with the kind and the limit', async () => {
    expect((await get('search', { q: 'w' })).status).toBe(400)
    expect(searchMock).not.toHaveBeenCalled()
    const res = await get('search', { q: 'web', kind: 'pod', limit: '20' })
    expect(res.status).toBe(200)
    expect(searchMock).toHaveBeenCalledWith(['a', 'b'], 'web', 'pod', 20)
    expect(await readJson(res)).toEqual({ objects: [{ clusterId: 'a', name: 'web-1', clusterName: 'lab' }], more: false, incomplete: [] })
  })

  it('answers empty without asking when the tenant has no cluster', async () => {
    listMock.mockResolvedValue([])
    expect(await readJson(await get('problems'))).toEqual({ problems: [] })
    expect(problemsMock).not.toHaveBeenCalled()
  })
})
