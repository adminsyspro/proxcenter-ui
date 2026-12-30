import { beforeEach, describe, expect, it, vi } from 'vitest'

const { proxyMock, listMock, requestMock, agentMock } = vi.hoisted(() => ({ proxyMock: vi.fn(), listMock: vi.fn(), requestMock: vi.fn(), agentMock: vi.fn() }))
vi.mock('@/lib/k8s/server/client', () => ({ buildKubeClient: () => ({ ok: true, kc: { fake: 'kc' }, makeApiClient: () => ({ listServiceForAllNamespaces: listMock }) }) }))
const projectNamespaces = vi.hoisted(() => vi.fn())
vi.mock('@/lib/k8s/projects/repository', () => ({ projectNamespaceNames: (...a: unknown[]) => projectNamespaces(...a) }))
vi.mock('@/lib/k8s/server/serviceProxy', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/k8s/server/serviceProxy')>()), proxyGetJson: (...a: unknown[]) => proxyMock(...a) }))
vi.mock('@/lib/k8s/registries/http', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/k8s/registries/http')>()),
  registryAgent: (...a: unknown[]) => agentMock(...a),
  registryRequest: (...a: unknown[]) => requestMock(...a),
}))

import { ProxyError } from '@/lib/k8s/server/serviceProxy'
import { RegistryError } from '@/lib/k8s/registries/http'
import { clearSourceCache, promQuery, promRange, resolveSource, testSource } from './client'

const input = { clusterId: 'c1', credentialVersion: 1, server: 'https://k:6443', cred: { type: 'token' as const, value: 't' } }
const svc = (namespace: string, name: string, port = 9090) => ({ metadata: { namespace, name }, spec: { ports: [{ port, name: 'http' }] } })
const vector = (n: number) => ({ status: 'success', data: { resultType: 'vector', result: [{ metric: {}, value: [0, String(n)] }] } })

beforeEach(() => {
  projectNamespaces.mockReset().mockResolvedValue(new Set())
  clearSourceCache('c1')
  proxyMock.mockReset()
  listMock.mockReset().mockResolvedValue({ items: [] })
  requestMock.mockReset()
  agentMock.mockReset().mockReturnValue({ agent: true })
})

describe('resolveSource, automatic', () => {
  it('never takes the Prometheus of a namespace a project holds, even when it answers', async () => {
    projectNamespaces.mockResolvedValue(new Set(['team-a']))
    listMock.mockImplementation(async ({ labelSelector }: { labelSelector: string }) =>
      labelSelector === 'app.kubernetes.io/name=prometheus' ? { items: [svc('team-a', 'prometheus'), svc('monitoring', 'prometheus-server', 80)] } : { items: [] })
    proxyMock.mockImplementation(async () => vector(42))
    const r = await resolveSource(input, null)
    expect(r.ok && r.source.kind === 'service' && r.source.target.namespace).toBe('monitoring')
    expect(proxyMock.mock.calls.every(c => (c[1] as { namespace: string }).namespace !== 'team-a')).toBe(true)
  })
  it('finds no Prometheus when the only one is in a project\'s namespace', async () => {
    projectNamespaces.mockResolvedValue(new Set(['team-a']))
    listMock.mockImplementation(async () => ({ items: [svc('team-a', 'prometheus')] }))
    // Another cluster: the source of a cluster is kept a few minutes.
    expect(await resolveSource({ ...input, clusterId: 'c-only-project' }, null)).toEqual({ ok: false, error: 'no_prometheus' })
    expect(proxyMock).not.toHaveBeenCalled()
  })

  it('prefers a Prometheus outside istio-system that collects the containers metrics', async () => {
    listMock.mockImplementation(async ({ labelSelector }: { labelSelector: string }) =>
      labelSelector === 'app.kubernetes.io/name=prometheus' ? { items: [svc('istio-system', 'prometheus'), svc('monitoring', 'prometheus-server', 80), svc('obs', 'prometheus-empty')] } : { items: [] })
    proxyMock.mockImplementation(async (_kc: unknown, target: { namespace: string }) => vector(target.namespace === 'obs' ? 0 : 42))
    const r = await resolveSource(input, null)
    expect(r.ok && r.source.kind === 'service' && r.source.target).toEqual({ namespace: 'monitoring', service: 'prometheus-server', port: 80 })
  })

  it('falls back on Istio\'s, then says there is none', async () => {
    listMock.mockImplementation(async ({ labelSelector }: { labelSelector: string }) => (labelSelector === 'app=prometheus' ? { items: [svc('istio-system', 'prometheus')] } : { items: [] }))
    proxyMock.mockResolvedValue(vector(3))
    const r = await resolveSource(input, null)
    expect(r.ok && r.source.kind === 'service' && r.source.target.namespace).toBe('istio-system')
    clearSourceCache('c1')
    listMock.mockResolvedValue({ items: [] })
    expect(await resolveSource(input, null)).toMatchObject({ ok: false, error: 'no_prometheus' })
  })

  it('says when the only Prometheus does not collect the containers metrics', async () => {
    listMock.mockResolvedValueOnce({ items: [svc('obs', 'prometheus')] })
    proxyMock.mockResolvedValue(vector(0))
    expect(await resolveSource(input, null)).toMatchObject({ ok: false, error: 'no_cadvisor' })
  })

  it('keeps its choice five minutes', async () => {
    listMock.mockResolvedValue({ items: [svc('obs', 'prometheus')] })
    proxyMock.mockResolvedValue(vector(1))
    await resolveSource(input, null)
    await resolveSource(input, null)
    expect(listMock.mock.calls.length).toBeLessThanOrEqual(3)
    const first = listMock.mock.calls.length
    await resolveSource(input, null)
    expect(listMock.mock.calls.length).toBe(first)
  })
})

describe('resolveSource, failures', () => {
  it('keeps a passing failure thirty seconds only, the absence of Prometheus five minutes', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 })
    try {
      listMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
      expect(await resolveSource(input, null)).toMatchObject({ ok: false, error: 'unreachable' })
      vi.advanceTimersByTime(31_000)
      listMock.mockResolvedValue({ items: [svc('obs', 'prometheus')] })
      proxyMock.mockResolvedValue(vector(3))
      expect(await resolveSource(input, null)).toMatchObject({ ok: true })
      clearSourceCache('c1')
      listMock.mockResolvedValue({ items: [] })
      expect(await resolveSource(input, null)).toMatchObject({ ok: false, error: 'no_prometheus' })
      const calls = listMock.mock.calls.length
      vi.advanceTimersByTime(60_000)
      await resolveSource(input, null)
      expect(listMock.mock.calls.length).toBe(calls)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('resolveSource, configured', () => {
  it('uses the designated service or the external address with its token and TLS options', async () => {
    const s = await resolveSource(input, { mode: 'service', serviceNamespace: 'monitoring', serviceName: 'prometheus-k8s', servicePort: 9090, insecureSkipTlsVerify: false, matchers: 'cluster="a"' })
    expect(s).toMatchObject({ ok: true, source: { kind: 'service', target: { namespace: 'monitoring', service: 'prometheus-k8s', port: 9090 }, matchers: 'cluster="a"' } })
    const e = await resolveSource(input, { mode: 'external', externalUrl: 'https://prom.example//', token: 'tok', caDataPem: 'PEM', insecureSkipTlsVerify: false })
    expect(e.ok && e.source.kind).toBe('external')
    expect(agentMock).toHaveBeenCalledWith({ caDataPem: 'PEM', insecure: false })
    requestMock.mockResolvedValue({ status: 200, headers: {}, text: JSON.stringify(vector(5)) })
    if (!e.ok) throw new Error('no source')
    const q = await promQuery(e.source, 'up')
    expect(q).toMatchObject({ ok: true })
    expect(String(requestMock.mock.calls[0][1])).toBe('https://prom.example/api/v1/query?query=up')
    expect(requestMock.mock.calls[0][2]).toEqual({ headers: { Authorization: 'Bearer tok', Accept: 'application/json' }, timeoutMs: 15_000, countedAs: 'k:6443' })
  })
})

describe('promQuery and promRange', () => {
  const source = { kind: 'service' as const, id: 'c1:svc', kc: {} as never, target: { namespace: 'm', service: 'p', port: 9090 } }

  it('asks query_range with the range and caches the answer thirty seconds', async () => {
    proxyMock.mockResolvedValue({ status: 'success', data: { resultType: 'matrix', result: [] } })
    const range = { start: 100, end: 200, step: 15, window: 300 }
    await promRange(source, 'sum(x)', range)
    await promRange(source, 'sum(x)', range)
    expect(proxyMock).toHaveBeenCalledTimes(1)
    expect(proxyMock.mock.calls[0].slice(1, 4)).toEqual([source.target, 'api/v1/query_range', { query: 'sum(x)', start: '100', end: '200', step: '15' }])
  })

  it('never passes a raw answer on: an error status, a non-JSON body, a refusal, a timeout', async () => {
    proxyMock.mockResolvedValueOnce({ status: 'error', error: 'secret internal detail' })
    const bad = await promQuery(source, 'a')
    expect(bad).toEqual({ ok: false, error: 'bad_answer' })
    proxyMock.mockRejectedValueOnce(new ProxyError('proxied GET answered 403', 403))
    expect(await promQuery(source, 'b')).toEqual({ ok: false, error: 'forbidden' })
    // The proxy's own messages and codes (serviceProxy.ts).
    proxyMock.mockRejectedValueOnce(new ProxyError('proxied GET exceeded 15000ms'))
    expect(await promQuery(source, 'c')).toEqual({ ok: false, error: 'timeout' })
    proxyMock.mockRejectedValueOnce(new ProxyError('proxied GET answered 400', 400))
    expect(await promQuery(source, 'c2')).toEqual({ ok: false, error: 'bad_answer' })
    proxyMock.mockRejectedValueOnce(new ProxyError('proxied GET answered 422', 422))
    expect(await promQuery(source, 'c3')).toEqual({ ok: false, error: 'bad_answer' })
    proxyMock.mockRejectedValueOnce(new ProxyError('proxied answer is not JSON', 502))
    expect(await promQuery(source, 'c4')).toEqual({ ok: false, error: 'bad_answer' })
    proxyMock.mockRejectedValueOnce(new ProxyError('proxied answer too large'))
    expect(await promQuery(source, 'c5')).toEqual({ ok: false, error: 'too_large' })
    proxyMock.mockRejectedValueOnce(new ProxyError('connect ECONNREFUSED'))
    expect(await promQuery(source, 'd')).toEqual({ ok: false, error: 'unreachable' })
    const ext = { kind: 'external' as const, id: 'c1:ext', url: 'https://p.example', agent: {} as never }
    requestMock.mockResolvedValueOnce({ status: 200, headers: {}, text: '<html>internal admin page</html>' })
    expect(await promQuery(ext, 'e')).toEqual({ ok: false, error: 'bad_answer' })
    requestMock.mockRejectedValueOnce(new RegistryError('tls', 'TLS: UNABLE_TO_VERIFY_LEAF_SIGNATURE'))
    expect(await promQuery(ext, 'f')).toEqual({ ok: false, error: 'tls' })
    requestMock.mockRejectedValueOnce(new RegistryError('blocked', 'address not allowed'))
    expect(await promQuery(ext, 'g')).toEqual({ ok: false, error: 'blocked' })
    requestMock.mockRejectedValueOnce(new RegistryError('timeout', 'registry did not answer in time'))
    expect(await promQuery(ext, 'h')).toEqual({ ok: false, error: 'timeout' })
  })
})

describe('what the answers hold in memory', () => {
  const ext = { kind: 'external' as const, id: 'c1:ext', url: 'https://p.example', agent: {} as never, countedAs: 'k:6443' }
  /** An answer that weighs about `mib` MiB once read. */
  const heavy = (mib: number) => ({ status: 200, headers: {}, text: JSON.stringify({ status: 'success', data: { result: Array.from({ length: mib }, () => ({ v: 'a'.repeat(1 << 19) })) } }) })
  const asked = () => requestMock.mock.calls.length

  it('an external Prometheus is counted with its cluster', async () => {
    const r = await resolveSource(input, { mode: 'external', externalUrl: 'https://prom.example', insecureSkipTlsVerify: false })
    if (!r.ok) throw new Error('no source')
    requestMock.mockResolvedValue({ status: 200, headers: {}, text: JSON.stringify(vector(1)) })
    await promQuery(r.source, 'up')
    expect(requestMock.mock.calls[0][2]).toMatchObject({ countedAs: 'k:6443' })
  })

  it('an answer made of countless empty values is given, not kept', async () => {
    requestMock.mockResolvedValue({ status: 200, headers: {}, text: `{"status":"success","data":{"result":[${'{},'.repeat(400_000)}{}]}}` })
    expect((await promQuery(ext, 'empty')).ok).toBe(true)
    await promQuery(ext, 'empty')
    expect(asked()).toBe(2)
  })

  it('the same through a Service of the cluster', async () => {
    const source = { kind: 'service' as const, id: 'c1:svc', kc: {} as never, target: { namespace: 'm', service: 'p', port: 9090 } }
    proxyMock.mockResolvedValue({ status: 'success', data: { result: Array.from({ length: 400_000 }, () => ({})) } })
    await promQuery(source, 'empty')
    await promQuery(source, 'empty')
    expect(proxyMock).toHaveBeenCalledTimes(2)
  })

  it('answers of an ordinary size are kept, the oldest go when together they hold too much', async () => {
    requestMock.mockImplementation(async () => heavy(10))
    for (let i = 0; i < 4; i++) await promQuery(ext, `q${i}`)
    await promQuery(ext, 'q0')
    expect(asked()).toBe(4)
    for (let i = 4; i < 9; i++) await promQuery(ext, `q${i}`)
    expect(asked()).toBe(9)
    await promQuery(ext, 'q8')
    expect(asked()).toBe(9)
    await promQuery(ext, 'q0')
    expect(asked()).toBe(10)
  })

  it('what an expired or forgotten answer held is free again', async () => {
    requestMock.mockImplementation(async () => heavy(10))
    for (let i = 0; i < 5; i++) await promQuery(ext, `r${i}`)
    clearSourceCache('c1')
    for (let i = 0; i < 5; i++) await promQuery(ext, `r${i}`)
    expect(asked()).toBe(10)
    await promQuery(ext, 'r0')
    expect(asked()).toBe(10)
  })
})

describe('testSource', () => {
  it('says how many cAdvisor series the source holds, nothing else', async () => {
    proxyMock.mockResolvedValue(vector(165))
    expect(await testSource(input, { mode: 'service', serviceNamespace: 'm', serviceName: 'p', servicePort: 9090, insecureSkipTlsVerify: false })).toEqual({ ok: true, series: 165 })
  })
})
