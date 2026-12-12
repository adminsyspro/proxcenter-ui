import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const gateMock = vi.fn()
const listMock = vi.fn()
const getMock = vi.fn()
// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts.
/** A granted gate reads the whole cluster, as for a caller with the right on it. */
const withScope = (r: any) => (r?.ok ? { scope: { all: true }, ...r } : r)

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sViewCluster', () => ({ requireK8sViewCluster: async (...a: any[]) => withScope(await gateMock(...a)) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ listResources: (...a: any[]) => listMock(...a), getResource: (...a: any[]) => getMock(...a), credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
const crListMock = vi.fn()
const crGetMock = vi.fn()
vi.mock('@/lib/k8s/server/customResources', () => ({
  parseCustomKind: (k: string) => (k.startsWith('cr:') ? { group: 'g', version: 'v1', plural: 'things' } : null),
  listCustomObjects: (...a: any[]) => crListMock(...a),
  getCustomObject: (...a: any[]) => crGetMock(...a),
}))

const okGate = { ok: true, tenantId: 't1', cluster: { id: 'c1', credentialVersion: 3 }, credential: {} }

beforeEach(() => {
  gateMock.mockReset().mockResolvedValue(okGate)
  listMock.mockReset().mockResolvedValue({ ok: true, value: { items: [{ kind: 'pod', name: 'p1' }], truncated: false } })
  getMock.mockReset().mockResolvedValue({ ok: true, value: { detail: { ref: { kind: 'pod', name: 'p1' } } } })
})

describe('GET resources', () => {
  it('403 when gate denies', async () => {
    gateMock.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'c1' }, searchParams: { kind: 'pod' } })
    expect(res.status).toBe(403)
  })
  it('reads nothing for a name or a namespace that would walk the API tree', async () => {
    const GET = (await import('./route')).GET
    for (const searchParams of [
      { kind: 'namespace', name: 'pt-artex/configmaps/kube-root-ca.crt' },
      { kind: 'node', name: 'lab-rke2-cp-1/proxy/pods' },
      { kind: 'configmap', namespace: 'pt-artex/secrets', name: 'x' },
      { kind: 'configmap', namespace: 'pt-artex/secrets' },
    ]) {
      const res = await callRoute(GET, { params: { id: 'c1' }, searchParams: searchParams as Record<string, string> })
      expect(res.status, JSON.stringify(searchParams)).toBe(404)
    }
    expect(getMock).not.toHaveBeenCalled()
    expect(listMock).not.toHaveBeenCalled()
  })

  it('400 when kind missing or not allowlisted', async () => {
    const GET = (await import('./route')).GET
    expect((await callRoute(GET, { params: { id: 'c1' } })).status).toBe(400)
    expect((await callRoute(GET, { params: { id: 'c1' }, searchParams: { kind: 'nope' } })).status).toBe(400)
  })
  it('400 when namespaced kind detail lacks namespace', async () => {
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'c1' }, searchParams: { kind: 'pod', name: 'p1' } })
    expect(res.status).toBe(400)
  })
  it('lists', async () => {
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'c1' }, searchParams: { kind: 'pod', namespace: 'demo' } })
    expect(res.status).toBe(200)
    expect(((await readJson(res)) as any).items[0].name).toBe('p1')
    expect(listMock).toHaveBeenCalledWith(expect.objectContaining({ clusterId: 'c1', credentialVersion: 3, kind: 'pod', namespace: 'demo' }))
  })
  it('gets detail when name present', async () => {
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'c1' }, searchParams: { kind: 'pod', namespace: 'demo', name: 'p1' } })
    expect(res.status).toBe(200)
    expect(((await readJson(res)) as any).detail.ref.name).toBe('p1')
    expect(getMock).toHaveBeenCalledWith(expect.objectContaining({ clusterId: 'c1', credentialVersion: 3, kind: 'pod', namespace: 'demo', name: 'p1' }))
  })
  it('502 when the cluster is unreachable (ok:false)', async () => {
    listMock.mockResolvedValue({ ok: false, error: 'down' })
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params: { id: 'c1' }, searchParams: { kind: 'pod' } })
    expect(res.status).toBe(502)
  })
  it('says what went wrong with one object: 404 when gone, 403 when refused, 502 otherwise', async () => {
    const GET = (await import('./route')).GET
    const ask = () => callRoute(GET, { params: { id: 'c1' }, searchParams: { kind: 'event', namespace: 'demo', name: 'e1' } })
    getMock.mockResolvedValue({ ok: false, error: 'not_found' })
    expect((await ask()).status).toBe(404)
    getMock.mockResolvedValue({ ok: false, error: 'forbidden' })
    expect((await ask()).status).toBe(403)
    getMock.mockResolvedValue({ ok: false, error: 'unreachable' })
    expect((await ask()).status).toBe(502)
  })
})

describe('GET resources as a project member', () => {
  const member = { all: false, namespaces: new Set(['web-prod', 'web-dev']), projects: [{ id: 'p1', name: 'web' }] }
  beforeEach(() => { gateMock.mockResolvedValue({ ...okGate, scope: member }) })
  const get = async (searchParams: Record<string, string>) => callRoute((await import('./route')).GET, { params: { id: 'c1' }, searchParams })

  it('asks the gate for projects', async () => {
    await get({ kind: 'pod', namespace: 'web-prod' })
    expect(gateMock).toHaveBeenCalledWith('c1', { projects: true })
  })

  it('lists every namespace of its projects one by one, never the whole cluster', async () => {
    listMock.mockImplementation(async (a: any) => ({ ok: true, value: { items: [{ kind: 'pod', name: `${a.namespace}-pod`, namespace: a.namespace }], truncated: false } }))
    const res = await get({ kind: 'pod' })
    expect(res.status).toBe(200)
    expect(((await readJson(res)) as any).items.map((i: any) => i.name)).toEqual(['web-dev-pod', 'web-prod-pod'])
    expect(listMock.mock.calls.map(c => c[0].namespace)).toEqual(['web-dev', 'web-prod'])
  })

  it('refuses a namespace outside its projects, and the cluster-wide kinds', async () => {
    expect((await get({ kind: 'pod', namespace: 'kube-system' })).status).toBe(403)
    expect((await get({ kind: 'pod', namespace: 'kube-system', name: 'x' })).status).toBe(403)
    expect((await get({ kind: 'node' })).status).toBe(403)
    expect(listMock).not.toHaveBeenCalled()
    expect(getMock).not.toHaveBeenCalled()
  })

  it('sees the Namespace objects of its projects only', async () => {
    listMock.mockResolvedValue({ ok: true, value: { items: [{ kind: 'namespace', name: 'web-prod' }, { kind: 'namespace', name: 'kube-system' }], truncated: false } })
    const res = await get({ kind: 'namespace' })
    expect(((await readJson(res)) as any).items.map((i: any) => i.name)).toEqual(['web-prod'])
    expect((await get({ kind: 'namespace', name: 'web-prod' })).status).toBe(200)
    expect((await get({ kind: 'namespace', name: 'kube-system' })).status).toBe(403)
  })

  it('fails whole when one namespace cannot be read', async () => {
    listMock.mockImplementation(async (a: any) => (a.namespace === 'web-dev' ? { ok: false, error: 'unreachable' } : { ok: true, value: { items: [], truncated: false } }))
    expect((await get({ kind: 'pod' })).status).toBe(502)
  })

  it('reads custom objects of its namespaces only, never a cluster-scoped one', async () => {
    crListMock.mockImplementation(async (_i: unknown, _k: string, ns: string) => ({ ok: true, value: { items: [{ name: `${ns}-x`, namespace: ns }, { name: 'global' }], truncated: false } }))
    const res = await get({ kind: 'cr:g/v1/things' })
    expect(((await readJson(res)) as any).items.map((i: any) => i.name)).toEqual(['web-dev-x', 'web-prod-x'])
    expect((await get({ kind: 'cr:g/v1/things', namespace: 'kube-system' })).status).toBe(403)
    crGetMock.mockResolvedValue({ ok: true, value: { ref: { kind: 'Thing', name: 'x', namespace: 'web-prod' } } })
    expect((await get({ kind: 'cr:g/v1/things', namespace: 'web-prod', name: 'x' })).status).toBe(200)
    crGetMock.mockResolvedValue({ ok: true, value: { ref: { kind: 'Thing', name: 'x' } } })
    expect((await get({ kind: 'cr:g/v1/things', namespace: 'web-prod', name: 'x' })).status).toBe(403)
    expect((await get({ kind: 'cr:g/v1/things', name: 'x' })).status).toBe(403)
    crGetMock.mockResolvedValue({ ok: false, errorCode: 'not_found' })
    expect((await get({ kind: 'cr:g/v1/things', namespace: 'web-prod', name: 'x' })).status).toBe(404)
  })
})
