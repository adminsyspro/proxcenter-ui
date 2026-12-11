import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const accessMock = vi.fn()
const listMock = vi.fn()
const perimeterMock = vi.fn()
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ k8sClusterPerimeter: (...a: any[]) => perimeterMock(...a), inPerimeter: (p: any, id: string) => p.all || p.clusters.has(id) }))

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view' } }))
vi.mock('@/lib/k8s/registries/routeAccess', () => ({ requireRegistry: (...a: any[]) => accessMock(...a) }))
vi.mock('@/lib/k8s/registries/repository', () => ({ connOf: (r: any) => ({ registryHost: r.registryHost, username: r.username, secret: 's3cret' }) }))
vi.mock('@/lib/k8s/registries/pullSecrets', () => ({ pullSecretsOfRegistry: (...a: any[]) => listMock(...a) }))

const listing = {
  items: [{ clusterId: 'c1', clusterName: 'prod', namespace: 'shop', name: 'lab-pull', serviceAccounts: ['default'], createdAt: null, current: true }],
  clusters: [{ clusterId: 'c1', clusterName: 'prod', ok: true, truncated: false }],
}

beforeEach(() => {
  perimeterMock.mockReset().mockResolvedValue({ all: true, clusters: new Set() })
  accessMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1', row: { id: 'g1', name: 'lab', registryHost: 'h.lab', username: 'robot' } })
  listMock.mockReset().mockResolvedValue(listing)
})

describe('GET registry pull-secrets', () => {
  it('serves the secrets of the registry with k8s.view, its credentials compared on the server only', async () => {
    const res = await callRoute((await import('./route')).GET, { params: { id: 'g1' } })
    expect(res.status).toBe(200)
    const body = await readJson(res)
    expect(body).toEqual(listing)
    expect(JSON.stringify(body)).not.toContain('s3cret')
    expect(accessMock).toHaveBeenCalledWith('g1', 'k8s.view')
    expect(listMock).toHaveBeenCalledWith('t1', { id: 'g1', name: 'lab' }, { registryHost: 'h.lab', username: 'robot', secret: 's3cret' }, expect.any(Function))
  })

  it('reads only the clusters the caller may view', async () => {
    perimeterMock.mockResolvedValue({ all: false, clusters: new Set(['c1']) })
    await callRoute((await import('./route')).GET, { params: { id: 'g1' } })
    expect(perimeterMock).toHaveBeenCalledWith('k8s.view')
    const mayRead = listMock.mock.calls[0][3] as (id: string) => boolean
    expect([mayRead('c1'), mayRead('c2')]).toEqual([true, false])
    perimeterMock.mockResolvedValue({ response: new Response(null, { status: 401 }) })
    expect((await callRoute((await import('./route')).GET, { params: { id: 'g1' } })).status).toBe(401)
  })

  it('stops at the access check', async () => {
    accessMock.mockResolvedValue({ ok: false, response: new Response(null, { status: 404 }) })
    expect((await callRoute((await import('./route')).GET, { params: { id: 'gx' } })).status).toBe(404)
    expect(listMock).not.toHaveBeenCalled()
  })
})
