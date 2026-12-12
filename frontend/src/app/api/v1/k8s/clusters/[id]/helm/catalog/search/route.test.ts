import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
const searchMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/helm/catalog', () => ({ searchCatalog: (...a: any[]) => searchMock(...a) }))

import { GET } from './route'

const call = (searchParams: Record<string, string>) => callRoute(GET, { params: { id: 'c1' }, searchParams })

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 1 }, credential: {} })
  searchMock.mockReset().mockResolvedValue({ ok: true, value: { packages: [{ id: 'p1' }], total: 1 } })
})

describe('GET helm catalog search', () => {
  it('refuses without k8s.view', async () => {
    permMock.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await call({ q: 'grafana' })).status).toBe(403)
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    expect(searchMock).not.toHaveBeenCalled()
  })
  it('404 for a cluster of another tenant', async () => {
    getWithCredMock.mockResolvedValueOnce(null)
    expect((await call({ q: 'grafana' })).status).toBe(404)
    expect(searchMock).not.toHaveBeenCalled()
  })
  it('relays the payload, page 1 by default', async () => {
    const res = await call({ q: 'grafana' })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ packages: [{ id: 'p1' }], total: 1 })
    expect(searchMock).toHaveBeenCalledWith({ text: 'grafana', offset: 0, limit: 20, official: false, verified: false })
  })
  it('turns the page and the flags into the orchestrator query', async () => {
    await call({ q: ' grafana ', page: '3', official: 'true', verified: '1' })
    expect(searchMock).toHaveBeenCalledWith({ text: 'grafana', offset: 40, limit: 20, official: true, verified: true })
  })
  it('refuses a query under 2 characters without calling the orchestrator', async () => {
    const res = await call({ q: 'g' })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'invalid_request' })
    expect((await call({ q: '  ' })).status).toBe(400)
    expect((await call({})).status).toBe(400)
    expect(searchMock).not.toHaveBeenCalled()
  })
  it('refuses a query over 200 characters and a bad page', async () => {
    expect((await call({ q: 'a'.repeat(201) })).status).toBe(400)
    expect((await call({ q: 'grafana', page: '0' })).status).toBe(400)
    expect((await call({ q: 'grafana', page: 'x' })).status).toBe(400)
    expect(searchMock).not.toHaveBeenCalled()
  })
  it('passes special characters intact', async () => {
    await call({ q: 'graf ana&x' })
    expect(searchMock.mock.calls[0][0].text).toBe('graf ana&x')
  })
  it('429 from the orchestrator stays 429 with its code', async () => {
    searchMock.mockResolvedValueOnce({ ok: false, status: 429, code: 'catalog_rate_limited' })
    const res = await call({ q: 'grafana' })
    expect(res.status).toBe(429)
    expect(await readJson(res)).toEqual({ error: 'catalog_rate_limited' })
  })
  it('502 orchestrator_unavailable when unreachable', async () => {
    searchMock.mockResolvedValueOnce({ ok: false, status: 502, code: 'orchestrator_unavailable' })
    const res = await call({ q: 'grafana' })
    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: 'orchestrator_unavailable' })
  })
})
