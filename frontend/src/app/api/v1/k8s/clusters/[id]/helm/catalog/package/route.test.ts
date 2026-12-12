import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
const packageMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/helm/catalog', () => ({ getCatalogPackage: (...a: any[]) => packageMock(...a) }))

import { GET } from './route'

const call = (searchParams: Record<string, string>) => callRoute(GET, { params: { id: 'c1' }, searchParams })
const ok = { repo: 'grafana', chart: 'grafana' }

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 1 }, credential: {} })
  packageMock.mockReset().mockResolvedValue({ ok: true, value: { id: 'p1', readme: '# hi' } })
})

describe('GET helm catalog package', () => {
  it('refuses without k8s.view', async () => {
    permMock.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await call(ok)).status).toBe(403)
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    expect(packageMock).not.toHaveBeenCalled()
  })
  it('404 for a cluster of another tenant', async () => {
    getWithCredMock.mockResolvedValueOnce(null)
    expect((await call(ok)).status).toBe(404)
    expect(packageMock).not.toHaveBeenCalled()
  })
  it('relays the payload, with or without a version', async () => {
    const res = await call({ ...ok, version: '1.2.3+b1' })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ id: 'p1', readme: '# hi' })
    expect(packageMock).toHaveBeenCalledWith('grafana', 'grafana', '1.2.3+b1')
    await call(ok)
    expect(packageMock).toHaveBeenLastCalledWith('grafana', 'grafana', undefined)
  })
  it('refuses a bad repo, chart or version without calling the orchestrator', async () => {
    expect((await call({ chart: 'grafana' })).status).toBe(400)
    expect((await call({ repo: 'grafana' })).status).toBe(400)
    expect((await call({ repo: '../x', chart: 'grafana' })).status).toBe(400)
    expect((await call({ repo: 'grafana', chart: 'a/b' })).status).toBe(400)
    expect((await call({ ...ok, version: 'a b' })).status).toBe(400)
    expect((await call({ ...ok, version: '1'.repeat(65) })).status).toBe(400)
    expect(await readJson(await call({ repo: '-x', chart: 'y' }))).toEqual({ error: 'invalid_request' })
    expect(packageMock).not.toHaveBeenCalled()
  })
  it('429 from the orchestrator stays 429 with its code', async () => {
    packageMock.mockResolvedValueOnce({ ok: false, status: 429, code: 'catalog_rate_limited' })
    const res = await call(ok)
    expect(res.status).toBe(429)
    expect(await readJson(res)).toEqual({ error: 'catalog_rate_limited' })
  })
  it('502 orchestrator_unavailable when unreachable', async () => {
    packageMock.mockResolvedValueOnce({ ok: false, status: 502, code: 'orchestrator_unavailable' })
    const res = await call(ok)
    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: 'orchestrator_unavailable' })
  })
})
