import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const gateMock = vi.fn()
const logsMock = vi.fn()
const auditMock = vi.fn()
/** A granted gate reads the whole cluster, as for a caller with the right on it. */
const withScope = (r: any) => (r?.ok ? { scope: { all: true }, ...r } : r)

vi.mock('@/lib/k8s/requireK8sViewCluster', () => ({ requireK8sViewCluster: async (...a: any[]) => withScope(await gateMock(...a)) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ fetchPodLogs: (...a: any[]) => logsMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))

beforeEach(() => {
  gateMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1', cluster: { id: 'c1', name: 'dev', credentialVersion: 3 }, credential: {} })
  logsMock.mockReset().mockResolvedValue({ ok: true, value: { container: 'app', logs: 'line', truncated: false } })
  auditMock.mockReset().mockResolvedValue('a1')
})

describe('GET logs', () => {
  it('403 when gate denies', async () => {
    gateMock.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    const GET = (await import('./route')).GET
    expect((await callRoute(GET, { params: { id: 'c1' }, searchParams: { namespace: 'demo', pod: 'p1' } })).status).toBe(403)
  })
  it('reads no log for a pod, namespace or container name that would walk the API tree', async () => {
    const GET = (await import('./route')).GET
    for (const searchParams of [{ namespace: 'demo/secrets', pod: 'p1' }, { namespace: 'demo', pod: 'p1/exec' }, { namespace: 'demo', pod: 'p1', container: '../x' }]) {
      expect((await callRoute(GET, { params: { id: 'c1' }, searchParams: searchParams as Record<string, string> })).status, JSON.stringify(searchParams)).toBe(404)
    }
    expect(logsMock).not.toHaveBeenCalled()
  })
  it('400 when pod or namespace missing', async () => {
    const GET = (await import('./route')).GET
    expect((await callRoute(GET, { params: { id: 'c1' }, searchParams: { namespace: 'demo' } })).status).toBe(400)
  })
  it('400 when namespace missing', async () => {
    const GET = (await import('./route')).GET
    expect((await callRoute(GET, { params: { id: 'c1' }, searchParams: { pod: 'p1' } })).status).toBe(400)
  })
  it('returns logs and audits success', async () => {
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'c1' }, searchParams: { namespace: 'demo', pod: 'p1', container: 'app', previous: '1' } })
    expect(res.status).toBe(200)
    expect(((await readJson(res)) as any).logs).toBe('line')
    expect(logsMock).toHaveBeenCalledWith(expect.objectContaining({ pod: 'p1', container: 'app', previous: true }))
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'logs', category: 'k8s', status: 'success' }))
  })
  it('502 + audit failure when the cluster is unreachable', async () => {
    logsMock.mockResolvedValue({ ok: false, error: 'down' })
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'c1' }, searchParams: { namespace: 'demo', pod: 'p1' } })
    expect(res.status).toBe(502)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'logs', status: 'failure' }))
  })
  it('502 body is fixed error string not orchestrator message', async () => {
    logsMock.mockResolvedValue({ ok: false, error: 'internal detail' })
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'c1' }, searchParams: { namespace: 'demo', pod: 'p1' } })
    expect(((await readJson(res)) as any).error).toBe('cluster unreachable')
  })
  it('credentialVersion comes from cluster row', async () => {
    const GET = (await import('./route')).GET
    await callRoute(GET, { params: { id: 'c1' }, searchParams: { namespace: 'demo', pod: 'p1' } })
    expect(logsMock).toHaveBeenCalledWith(expect.objectContaining({ credentialVersion: 3 }))
  })
})

describe('GET logs as a project member', () => {
  it('reads the pods of its namespaces only', async () => {
    const GET = (await import('./route')).GET
    gateMock.mockResolvedValue({ ok: true, tenantId: 't1', cluster: { id: 'c1', name: 'dev', credentialVersion: 3 }, credential: {}, scope: { all: false, namespaces: new Set(['web-prod', 'web-dev']), projects: [{ id: 'p1', name: 'web' }] } })
    logsMock.mockResolvedValue({ ok: true, value: { container: 'app', logs: 'x', truncated: false } })
    expect((await callRoute(GET, { params: { id: 'c1' }, searchParams: { namespace: 'kube-system', pod: 'p1' } })).status).toBe(403)
    expect(logsMock).not.toHaveBeenCalled()
    expect((await callRoute(GET, { params: { id: 'c1' }, searchParams: { namespace: 'web-prod', pod: 'p1' } })).status).toBe(200)
    expect(gateMock).toHaveBeenCalledWith('c1', { projects: true })
  })
})
