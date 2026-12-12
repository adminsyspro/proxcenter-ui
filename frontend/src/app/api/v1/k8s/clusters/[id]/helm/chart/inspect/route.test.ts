import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
const inspectMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/helm/catalog', () => ({ inspectChart: (...a: any[]) => inspectMock(...a) }))

import { POST } from './route'

const source = { type: 'artifacthub', repo: 'grafana', chart: 'grafana' }
const call = (body: unknown) => callRoute(POST, { params: { id: 'c1' }, body: body as any })
const info = { name: 'grafana', version: '1.0.0', values: 'a: 1\n', digest: 'sha256:x' }

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 1 }, credential: {} })
  inspectMock.mockReset().mockResolvedValue({ ok: true, value: info })
})

describe('POST helm chart inspect', () => {
  it('refuses without k8s.view', async () => {
    permMock.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await call({ source })).status).toBe(403)
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    expect(inspectMock).not.toHaveBeenCalled()
  })
  it('404 for a cluster of another tenant', async () => {
    getWithCredMock.mockResolvedValueOnce(null)
    expect((await call({ source })).status).toBe(404)
    expect(inspectMock).not.toHaveBeenCalled()
  })
  it('relays the payload with the source and version', async () => {
    const res = await call({ source: { ...source, extra: 'dropped' }, version: '1.0.0' })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual(info)
    expect(inspectMock).toHaveBeenCalledWith(source, '1.0.0', expect.any(AbortSignal))
    await call({ source })
    expect(inspectMock).toHaveBeenLastCalledWith(source, undefined, expect.any(AbortSignal))
  })
  it('a request the browser drops aborts the orchestrator call', async () => {
    let seen: AbortSignal | undefined
    inspectMock.mockImplementationOnce((_s: unknown, _v: unknown, signal: AbortSignal) => {
      seen = signal
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: false, status: 502, code: 'orchestrator_unavailable' })))
    })
    const browser = new AbortController()
    const req = new Request('http://test.local/_', { method: 'POST', body: JSON.stringify({ source, version: '1.0.0' }), headers: { 'content-type': 'application/json' }, signal: browser.signal })
    const pending = POST(req, { params: Promise.resolve({ id: 'c1' }) })
    await vi.waitFor(() => expect(seen).toBeDefined())
    expect(seen?.aborted).toBe(false)
    browser.abort()
    expect(seen?.aborted).toBe(true)
    expect((await pending).status).toBe(502)
  })
  it('refuses a bad body without calling the orchestrator', async () => {
    expect((await call({})).status).toBe(400)
    expect((await call({ source: { ...source, type: 'oci' } })).status).toBe(400)
    expect((await call({ source: { ...source, repo: '../x' } })).status).toBe(400)
    expect((await call({ source: { ...source, chart: 7 } })).status).toBe(400)
    expect((await call({ source, version: 'a b' })).status).toBe(400)
    expect(await readJson(await call({ source: null }))).toEqual({ error: 'invalid_request' })
    expect(inspectMock).not.toHaveBeenCalled()
  })
  it('429 from the orchestrator stays 429 with its code', async () => {
    inspectMock.mockResolvedValueOnce({ ok: false, status: 429, code: 'catalog_rate_limited' })
    const res = await call({ source })
    expect(res.status).toBe(429)
    expect(await readJson(res)).toEqual({ error: 'catalog_rate_limited' })
  })
  it('502 orchestrator_unavailable when unreachable', async () => {
    inspectMock.mockResolvedValueOnce({ ok: false, status: 502, code: 'orchestrator_unavailable' })
    const res = await call({ source })
    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: 'orchestrator_unavailable' })
  })
})
