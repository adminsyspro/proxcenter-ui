import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const gateMock = vi.fn()
const eventsMock = vi.fn()
// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts.
/** A granted gate reads the whole cluster, as for a caller with the right on it. */
const withScope = (r: any) => (r?.ok ? { scope: { all: true }, ...r } : r)

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sViewCluster', () => ({ requireK8sViewCluster: async (...a: any[]) => withScope(await gateMock(...a)) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ listEvents: (...a: any[]) => eventsMock(...a) }))

const okGate = { ok: true, tenantId: 't1', cluster: { id: 'c1', credentialVersion: 7 }, credential: {} }

beforeEach(() => {
  gateMock.mockReset().mockResolvedValue(okGate)
  eventsMock.mockReset().mockResolvedValue({ ok: true, value: { items: [{ reason: 'Pulled' }] } })
})

describe('GET events', () => {
  it('403 when gate denies', async () => {
    gateMock.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    const GET = (await import('./route')).GET
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(403)
  })
  it('lists no events for a namespace or name that would walk the API tree', async () => {
    const GET = (await import('./route')).GET
    for (const searchParams of [{ namespace: 'demo/configmaps' }, { namespace: 'demo', name: 'a/b' }]) {
      expect((await callRoute(GET, { params: { id: 'c1' }, searchParams: searchParams as Record<string, string> })).status, JSON.stringify(searchParams)).toBe(404)
    }
    expect(eventsMock).not.toHaveBeenCalled()
  })
  it('forwards uid + namespace and returns items', async () => {
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'c1' }, searchParams: { namespace: 'demo', uid: 'u9' } })
    expect(res.status).toBe(200)
    expect(((await readJson(res)) as any).items[0].reason).toBe('Pulled')
    expect(eventsMock).toHaveBeenCalledWith(
      expect.objectContaining({ clusterId: 'c1', credentialVersion: 7, namespace: 'demo', involvedUid: 'u9' }),
    )
  })
  it('forwards name param as involvedName', async () => {
    const GET = (await import('./route')).GET
    await callRoute(GET, { params: { id: 'c1' }, searchParams: { name: 'my-pod' } })
    expect(eventsMock).toHaveBeenCalledWith(expect.objectContaining({ involvedName: 'my-pod' }))
  })
  it('credentialVersion comes from cluster row not credential', async () => {
    const GET = (await import('./route')).GET
    await callRoute(GET, { params: { id: 'c1' } })
    expect(eventsMock).toHaveBeenCalledWith(expect.objectContaining({ credentialVersion: 7 }))
  })
  it('502 when the cluster is unreachable', async () => {
    eventsMock.mockResolvedValue({ ok: false, error: 'down' })
    const GET = (await import('./route')).GET
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(502)
  })
})

describe('GET events as a project member', () => {
  it('reads the namespaces of its projects one by one, newest first, and refuses another', async () => {
    gateMock.mockResolvedValue({ ...okGate, scope: { all: false, namespaces: new Set(['web-prod', 'web-dev']), projects: [{ id: 'p1', name: 'web' }] } })
    eventsMock.mockImplementation(async (a: any) => ({ ok: true, value: { items: [{ object: `Pod/${a.namespace}`, lastSeen: a.namespace === 'web-prod' ? '2026-12-09T10:00:00Z' : '2026-12-09T09:00:00Z' }] } }))
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'c1' } })
    expect(res.status).toBe(200)
    expect(((await readJson(res)) as any).items.map((i: any) => i.object)).toEqual(['Pod/web-prod', 'Pod/web-dev'])
    expect(gateMock).toHaveBeenCalledWith('c1', { projects: true })
    expect((await callRoute(GET, { params: { id: 'c1' }, searchParams: { namespace: 'kube-system' } })).status).toBe(403)
    eventsMock.mockResolvedValue({ ok: false, error: 'unreachable' })
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(502)
  })
})
