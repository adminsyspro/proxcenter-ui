import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Writer } from '../traffic/protobuf'

const core = {
  listServiceForAllNamespaces: vi.fn(), listNamespacedPod: vi.fn(), listNetworkPolicyForAllNamespaces: vi.fn(), listClusterCustomObject: vi.fn(), getAPIVersions: vi.fn(),
  listDeploymentForAllNamespaces: vi.fn(), listStatefulSetForAllNamespaces: vi.fn(), listDaemonSetForAllNamespaces: vi.fn(),
}
const prom = vi.fn()
let buildOk = true
const forward = vi.fn()
const stream = vi.fn()
vi.mock('./client', () => ({ buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => core, kc: { kc: true } } : { ok: false }) }))
vi.mock('./serviceProxy', async (orig) => ({ ...(await orig<typeof import('./serviceProxy')>()), proxyGetJson: (...a: any[]) => prom(...a) }))
vi.mock('./hubbleRelay', async (orig) => ({
  ...(await orig<typeof import('./hubbleRelay')>()),
  portForward: (...a: any[]) => forward(...a),
  grpcServerStream: (...a: any[]) => stream(...a),
}))

import { getTraffic, clearTrafficCache, readyPod, FLOW_LIMIT } from './traffic'
import { clearIntegrationCache } from './integrations'
import { clearPolicyCache } from './networkPolicies'
import { clearDiscoveryCache } from './discovery'
import { RelayError } from './hubbleRelay'
import { ProxyError } from './serviceProxy'

const input: any = { clusterId: 'c1', credentialVersion: 1 }
const SVC = { metadata: { namespace: 'kube-system', name: 'hubble-relay' }, spec: { selector: { 'k8s-app': 'hubble-relay' } } }
const POD = (name: string, ready: boolean, extra: any = {}) => ({ metadata: { name, ...extra }, status: { phase: 'Running', conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }] } })
const workload = (ns: string, name: string) => new Writer().string(3, ns).string(4, `k8s:app=${name}`).string(5, `${name}-1`).message(6, new Writer().string(1, name).string(2, 'Deployment'))
const flowMsg = (verdict: number) => new Writer().message(1, new Writer()
  .message(1, new Writer().varint(1, 1_700_000_000))
  .varint(2, verdict)
  .varint(25, 133)
  .message(6, new Writer().message(1, new Writer().varint(2, 6379)))
  .message(8, workload('a', 'web'))
  .message(9, workload('b', 'cart'))).finish()
const lostMsg = new Writer().message(3, new Writer().varint(2, 7)).finish()
const PROM_SVC = { metadata: { namespace: 'istio-system', name: 'prometheus' }, spec: { ports: [{ port: 9090 }] } }
const vector = (rows: { metric: Record<string, string>; value: string }[]) => ({ status: 'success', data: { result: rows.map(r => ({ metric: r.metric, value: [0, r.value] })) } })
const REQUESTS = vector([{ metric: { reporter: 'destination', source_workload: 'web', source_workload_namespace: 'a', destination_workload: 'cart', destination_workload_namespace: 'b', request_protocol: 'http', response_code: '200', connection_security_policy: 'mutual_tls' }, value: '40' }])
/** Istio on top of Hubble: the cluster serves networking.istio.io and Prometheus is found by its label. */
function withIstio() {
  core.getAPIVersions.mockResolvedValue({ groups: [{ name: 'networking.istio.io', preferredVersion: { version: 'v1' } }] })
  const bySelector: Record<string, unknown[]> = { 'k8s-app=hubble-relay': [SVC], 'app.kubernetes.io/name=prometheus': [PROM_SVC] }
  core.listServiceForAllNamespaces.mockImplementation(async ({ labelSelector }: { labelSelector: string }) => ({ items: bySelector[labelSelector] ?? [] }))
  prom.mockImplementation(async (_kc: unknown, _t: unknown, _p: string, { query }: { query: string }) => (query.includes('istio_requests_total') ? REQUESTS : vector([])))
}

beforeEach(() => {
  buildOk = true
  clearTrafficCache()
  clearIntegrationCache()
  clearPolicyCache()
  clearDiscoveryCache()
  core.listNetworkPolicyForAllNamespaces.mockReset().mockResolvedValue({ items: [{ metadata: { name: 'cart-in', namespace: 'b' }, spec: { podSelector: { matchLabels: { app: 'cart' } } } }] })
  core.getAPIVersions.mockReset().mockResolvedValue({ groups: [] })
  core.listClusterCustomObject.mockReset().mockResolvedValue({ items: [] })
  core.listServiceForAllNamespaces.mockReset().mockResolvedValue({ items: [SVC] })
  core.listNamespacedPod.mockReset().mockResolvedValue({ items: [POD('relay-old', false), POD('relay-1', true)] })
  forward.mockReset().mockResolvedValue('connection')
  prom.mockReset()
  for (const f of [core.listDeploymentForAllNamespaces, core.listStatefulSetForAllNamespaces, core.listDaemonSetForAllNamespaces]) f.mockReset().mockResolvedValue({ items: [] })
  stream.mockReset().mockResolvedValue([Buffer.from(flowMsg(1)), Buffer.from(flowMsg(2)), Buffer.from(lostMsg)])
})

describe('getTraffic', () => {
  it('reads the latest flows through a ready relay pod and keeps the graph 15 s', async () => {
    const r = await getTraffic(input)
    expect(r.ok).toBe(true)
    expect(r.value).toMatchObject({ flows: 2, lost: 7, coverage: true, edges: [{ source: 'w:a/Deployment/web', target: 'w:b/Deployment/cart', flows: 2, dropped: 1, kind: 'allowed' }] })
    expect(r.value!.nodes.find(n => n.id === 'w:b/Deployment/cart')?.isolation).toEqual({ ingress: ['b/cart-in'], egress: [] })
    expect(core.listNamespacedPod).toHaveBeenCalledWith({ namespace: 'kube-system', labelSelector: 'k8s-app=hubble-relay', limit: 20 })
    expect(forward).toHaveBeenCalledWith(input, 'kube-system', 'relay-1', 4245)
    const [conn, path, , limits] = stream.mock.calls[0]
    expect([conn, path]).toEqual(['connection', '/observer.Observer/GetFlows'])
    expect(limits).toMatchObject({ maxMessages: FLOW_LIMIT + 100, maxBytes: 8 * 1024 * 1024 })
    await getTraffic(input)
    expect(stream).toHaveBeenCalledTimes(1)
    await getTraffic(input, 'b')
    expect(stream).toHaveBeenCalledTimes(2)
  })

  it('still draws the graph when the policies cannot be read, coverage unknown', async () => {
    core.listNetworkPolicyForAllNamespaces.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    const r = await getTraffic(input)
    expect(r.value).toMatchObject({ coverage: false, edges: [{ kind: 'unknown' }] })
  })

  it('is 404 without Hubble Relay, relay without a ready pod', async () => {
    core.listServiceForAllNamespaces.mockResolvedValue({ items: [] })
    expect(await getTraffic(input)).toEqual({ ok: false, errorCode: 'not_found' })
    clearIntegrationCache()
    core.listServiceForAllNamespaces.mockResolvedValue({ items: [SVC] })
    core.listNamespacedPod.mockResolvedValue({ items: [POD('relay-1', false), POD('relay-2', true, { deletionTimestamp: 'x' })] })
    expect(await getTraffic(input)).toEqual({ ok: false, errorCode: 'relay' })
  })

  it('says forbidden when the port-forward is refused, relay for the relay\'s own failures', async () => {
    forward.mockRejectedValue(new RelayError('refused', 'forbidden'))
    expect(await getTraffic(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    forward.mockResolvedValue('connection')
    stream.mockRejectedValue(new RelayError('Hubble Relay: unavailable', 'relay'))
    expect(await getTraffic(input)).toEqual({ ok: false, errorCode: 'relay' })
    stream.mockResolvedValue([Buffer.from([0x0b])])
    expect(await getTraffic(input)).toEqual({ ok: false, errorCode: 'relay' })
    core.listNamespacedPod.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await getTraffic(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await getTraffic(input)).toEqual({ ok: false, errorCode: 'config' })
  })

  it('merges Istio\'s measures from Prometheus over the window', async () => {
    withIstio()
    const r = await getTraffic(input, undefined, '1h')
    expect(r.value).toMatchObject({ sources: ['hubble', 'istio'], window: '1h' })
    expect(r.value!.edges[0]).toMatchObject({ source: 'w:a/Deployment/web', target: 'w:b/Deployment/cart', flows: 2, mesh: { requests: 40, mtls: 40 } })
    expect(prom).toHaveBeenCalledTimes(3)
    const [kc, target, path, query, limits] = prom.mock.calls[0]
    expect([kc, target, path]).toEqual([{ kc: true }, { namespace: 'istio-system', service: 'prometheus', port: 9090 }, 'api/v1/query'])
    expect(query.query).toContain('[1h]')
    expect(limits).toEqual({ timeoutMs: 20_000, maxBytes: 4 * 1024 * 1024 })
    expect(core.listDeploymentForAllNamespaces).toHaveBeenCalled()
    await getTraffic(input, undefined, '1h')
    expect(prom).toHaveBeenCalledTimes(3)
  })

  it('shows the source that answered when the other fails, and the error when the only one does', async () => {
    withIstio()
    prom.mockRejectedValue(new ProxyError('down', 503))
    expect((await getTraffic(input)).value).toMatchObject({ sources: ['hubble'], failed: ['istio'] })
    clearTrafficCache()
    withIstio()
    stream.mockRejectedValue(new RelayError('Hubble Relay: unavailable', 'relay'))
    const r = await getTraffic(input)
    expect(r.value).toMatchObject({ sources: ['istio'], failed: ['hubble'], flows: 0 })
    expect(r.value!.edges[0]).toMatchObject({ source: 'w:a//web', target: 'w:b//cart', mesh: { requests: 40 } })
    clearTrafficCache()
    clearIntegrationCache()
    core.listServiceForAllNamespaces.mockImplementation(async ({ labelSelector }: { labelSelector: string }) => ({ items: labelSelector === 'app.kubernetes.io/name=prometheus' ? [PROM_SVC] : [] }))
    prom.mockRejectedValue(new ProxyError('refused', 403))
    expect(await getTraffic(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    clearTrafficCache()
    prom.mockRejectedValue(new ProxyError('down', 500))
    expect(await getTraffic(input)).toEqual({ ok: false, errorCode: 'prometheus' })
  })

  it('picks a running, ready pod', () => {
    expect(readyPod([POD('a', false), POD('b', true)])).toBe('b')
    expect(readyPod([{ metadata: { name: 'c' }, status: { phase: 'Pending' } }])).toBeNull()
    expect(readyPod([])).toBeNull()
  })
})
