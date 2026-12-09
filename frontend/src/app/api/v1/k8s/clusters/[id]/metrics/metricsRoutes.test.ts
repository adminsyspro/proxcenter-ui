import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  view: vi.fn(), helm: vi.fn(), get: vi.fn(), save: vi.fn(), del: vi.fn(), pod: vi.fn(), workload: vi.fn(), top: vi.fn(), test: vi.fn(), clear: vi.fn(), list: vi.fn(),
}))
/** A granted gate reads the whole cluster, as for a caller with the right on it. */
const withScope = (r: any) => (r?.ok ? { scope: { all: true }, ...r } : r)

vi.mock('@/lib/k8s/requireK8sViewCluster', () => ({ requireK8sViewCluster: async (...a: unknown[]) => withScope(await m.view(...a)) }))
vi.mock('@/lib/k8s/helm/routeAccess', () => ({ requireHelmCluster: async (...a: unknown[]) => withScope(await m.helm(...a)) }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' }, getRBACContext: async () => ({ principal: { userEmail: 'a@b' } }) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))
vi.mock('@/lib/k8s/metrics/sourceRepo', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/k8s/metrics/sourceRepo')>()),
  getMetricsSource: (...a: unknown[]) => m.get(...a),
  saveMetricsSource: (...a: unknown[]) => m.save(...a),
  deleteMetricsSource: (...a: unknown[]) => m.del(...a),
}))
vi.mock('@/lib/k8s/metrics/series', () => ({ podSeries: (...a: unknown[]) => m.pod(...a), workloadSeries: (...a: unknown[]) => m.workload(...a), topPods: (...a: unknown[]) => m.top(...a) }))
vi.mock('@/lib/k8s/metrics/client', () => ({ testSource: (...a: unknown[]) => m.test(...a), clearSourceCache: (...a: unknown[]) => m.clear(...a) }))
vi.mock('@/lib/k8s/server/client', () => ({ buildKubeClient: () => ({ ok: true, makeApiClient: () => ({ listServiceForAllNamespaces: m.list }) }) }))

import { GET as seriesGET } from './series/route'
import { GET as topGET } from './top/route'
import { GET as sourceGET, PUT as sourcePUT, DELETE as sourceDELETE } from './source/route'
import { POST as sourcePOST } from './source/test/route'

const gate = { ok: true, tenantId: 't1', cluster: { id: 'c1', credentialVersion: 2 }, credential: { apiServerUrl: 'https://k', credentialType: 'token', credential: 't', insecureSkipTlsVerify: false, contextName: 'x' } }
const helm = { ok: true, tenantId: 't1', clusterId: 'c1', clusterName: 'lab', credential: gate.credential, input: { clusterId: 'c1', credentialVersion: 2, server: 'https://k', cred: { type: 'token', value: 't' } } }
const stored = { mode: 'external', externalUrl: 'https://p.example', token: 's3cret', insecureSkipTlsVerify: false }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.view.mockResolvedValue(gate)
  m.helm.mockResolvedValue(helm)
  m.get.mockResolvedValue(null)
  m.pod.mockResolvedValue({ cpu: [], memory: [] })
  m.workload.mockResolvedValue({ cpuSum: [] })
  m.top.mockResolvedValue({ cpu: [], memory: [] })
  m.list.mockResolvedValue({ items: [] })
})

describe('series', () => {
  it('reads a pod or a workload over a period, with the cluster source', async () => {
    m.get.mockResolvedValue(stored)
    const res = await callRoute(seriesGET as any, { params: { id: 'c1' }, searchParams: { kind: 'pod', namespace: 'shop', name: 'web-1', period: '6h' } })
    expect(res.status).toBe(200)
    expect(m.pod.mock.calls[0].slice(1, 5)).toEqual([stored, 'shop', 'web-1', '6h'])
    await callRoute(seriesGET as any, { params: { id: 'c1' }, searchParams: { kind: 'cronjob', namespace: 'shop', name: 'nightly', period: '7d' } })
    expect(m.workload.mock.calls[0].slice(1, 6)).toEqual([stored, 'cronjob', 'shop', 'nightly', '7d'])
  })

  it('warns when an external Prometheus has no label matchers', async () => {
    m.get.mockResolvedValue(stored)
    expect(await readJson(await callRoute(seriesGET as any, { params: { id: 'c1' }, searchParams: { kind: 'pod', namespace: 'a', name: 'b', period: '1h' } }))).toMatchObject({ sharedSource: true })
    m.get.mockResolvedValue({ ...stored, matchers: 'cluster="a"' })
    expect((await readJson<{ sharedSource?: boolean }>(await callRoute(seriesGET as any, { params: { id: 'c1' }, searchParams: { kind: 'pod', namespace: 'a', name: 'b', period: '1h' } })))?.sharedSource).toBeUndefined()
  })

  it('refuses an unknown kind, period or a name that is not one, and passes the gate refusal on', async () => {
    for (const q of [{ kind: 'secret', namespace: 'a', name: 'b', period: '1h' }, { kind: 'pod', namespace: 'a', name: 'b', period: '2h' }, { kind: 'pod', namespace: 'A', name: 'b', period: '1h' }, { kind: 'pod', namespace: 'a', name: 'b"}', period: '1h' }]) {
      expect((await callRoute(seriesGET as any, { params: { id: 'c1' }, searchParams: q })).status, JSON.stringify(q)).toBe(400)
    }
    m.view.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    expect((await callRoute(seriesGET as any, { params: { id: 'c1' }, searchParams: { kind: 'pod', namespace: 'a', name: 'b', period: '1h' } })).status).toBe(403)
  })
})

describe('top', () => {
  it('ranks the pods with the cluster source', async () => {
    m.top.mockResolvedValue({ cpu: [{ namespace: 'a', pod: 'p', value: 1 }], memory: [] })
    expect(await readJson(await callRoute(topGET as any, { params: { id: 'c1' } }))).toEqual({ cpu: [{ namespace: 'a', pod: 'p', value: 1 }], memory: [] })
  })
})

describe('source', () => {
  it('shows the source without its token, with the cluster Prometheus candidates', async () => {
    m.get.mockResolvedValue(stored)
    m.list.mockResolvedValue({ items: [{ metadata: { namespace: 'monitoring', name: 'prometheus-k8s' }, spec: { ports: [{ port: 9090 }] } }, { metadata: { namespace: 'shop', name: 'web' }, spec: { ports: [{ port: 80 }] } }] })
    const body = await readJson<{ source: unknown; candidates: unknown }>(await callRoute(sourceGET as any, { params: { id: 'c1' } }))
    expect(JSON.stringify(body)).not.toContain('s3cret')
    expect(body?.source).toMatchObject({ mode: 'external', hasToken: true })
    expect(body?.candidates).toEqual([{ namespace: 'monitoring', name: 'prometheus-k8s', port: 9090 }])
    expect(m.helm).toHaveBeenCalledWith('c1', 'k8s.view')
  })

  it('saves with k8s.manage, forgets the chosen source, refuses a bad body', async () => {
    m.save.mockResolvedValue({ mode: 'service', hasToken: false, insecureSkipTlsVerify: false })
    const res = await callRoute(sourcePUT as any, { params: { id: 'c1' }, method: 'PUT', body: { mode: 'service', serviceNamespace: 'monitoring', serviceName: 'prometheus-k8s', servicePort: 9090 } })
    expect(res.status).toBe(200)
    expect(m.helm).toHaveBeenCalledWith('c1', 'k8s.manage')
    expect(m.save.mock.calls[0][0]).toBe('t1')
    expect(m.save.mock.calls[0][3]).toBe('a@b')
    expect(m.clear).toHaveBeenCalledWith('c1')
    expect((await callRoute(sourcePUT as any, { params: { id: 'c1' }, method: 'PUT', body: { mode: 'magic' } })).status).toBe(400)
  })

  it('goes back to automatic', async () => {
    m.del.mockResolvedValue(true)
    const body = await readJson<{ source: unknown }>(await callRoute(sourceDELETE as any, { params: { id: 'c1' }, method: 'DELETE' }))
    expect(body?.source).toMatchObject({ mode: 'auto' })
    expect(m.clear).toHaveBeenCalledWith('c1')
  })

  it('tests what is typed, with the stored token when none is typed', async () => {
    m.get.mockResolvedValue(stored)
    m.test.mockResolvedValue({ ok: true, series: 12 })
    const body = await readJson(await callRoute(sourcePOST as any, { params: { id: 'c1' }, method: 'POST', body: { mode: 'external', externalUrl: 'https://p.example' } }))
    expect(body).toEqual({ ok: true, series: 12 })
    expect(m.test.mock.calls[0][1]).toMatchObject({ mode: 'external', externalUrl: 'https://p.example', token: 's3cret' })
    await callRoute(sourcePOST as any, { params: { id: 'c1' }, method: 'POST', body: { mode: 'external', externalUrl: 'https://elsewhere.example' } })
    expect(m.test.mock.calls[1][1].token).toBeUndefined()
    await callRoute(sourcePOST as any, { params: { id: 'c1' }, method: 'POST', body: { mode: 'external', externalUrl: 'https://p.example', insecureSkipTlsVerify: true } })
    expect(m.test.mock.calls[2][1].token).toBeUndefined()
  })
})

describe('series as a project member', () => {
  it('reads its namespaces only', async () => {
    m.view.mockResolvedValue({ ...gate, scope: { all: false, namespaces: new Set(['web-prod', 'web-dev']), projects: [{ id: 'p1', name: 'web' }] } })
    expect((await callRoute(seriesGET as any, { params: { id: 'c1' }, searchParams: { kind: 'pod', namespace: 'kube-system', name: 'b', period: '1h' } })).status).toBe(403)
    expect(m.view).toHaveBeenCalledWith('c1', { projects: true })
  })
})
