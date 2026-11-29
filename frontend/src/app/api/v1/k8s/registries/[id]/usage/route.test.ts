import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const accessMock = vi.fn()
const indexMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view' } }))
vi.mock('@/lib/k8s/registries/routeAccess', () => ({ requireRegistry: (...a: any[]) => accessMock(...a) }))
vi.mock('@/lib/k8s/registries/usage', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/k8s/registries/usage')>()),
  tenantImageIndex: (...a: any[]) => indexMock(...a),
}))

beforeEach(() => {
  accessMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1', row: { id: 'g1', registryHost: 'harbor.lab' } })
  indexMock.mockReset().mockResolvedValue({
    images: [
      { host: 'harbor.lab', repository: 'proj/web', clusterId: 'c1', clusterName: 'prod', kind: 'deployment', namespace: 'shop', name: 'web', container: 'c', image: 'harbor.lab/proj/web:1', tag: '1' },
      { host: 'docker.io', repository: 'library/nginx', clusterId: 'c1', clusterName: 'prod', kind: 'deployment', namespace: 'shop', name: 'proxy', container: 'c', image: 'nginx' },
    ],
    clusters: [{ clusterId: 'c1', clusterName: 'prod', ok: true, truncated: false }],
    readAt: Date.UTC(2026, 10, 29),
  })
})

describe('GET usage', () => {
  it('serves the uses of the registry host, and asks a refresh only on refresh=1', async () => {
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'g1' }, url: 'http://localhost/x' })
    expect(res.status).toBe(200)
    const body: any = await readJson(res)
    expect(Object.keys(body.uses)).toEqual(['proj/web'])
    expect(body.clusters).toHaveLength(1)
    expect(body.readAt).toBe('2026-11-29T00:00:00.000Z')
    expect(indexMock).toHaveBeenCalledWith('t1', false)
    await callRoute(GET, { params: { id: 'g1' }, url: 'http://localhost/x?refresh=1' })
    expect(indexMock).toHaveBeenLastCalledWith('t1', true)
  })
  it('stops at the access check', async () => {
    accessMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 404 }) })
    expect((await callRoute((await import('./route')).GET, { params: { id: 'g1' }, url: 'http://localhost/x' })).status).toBe(404)
    expect(indexMock).not.toHaveBeenCalled()
  })
})
