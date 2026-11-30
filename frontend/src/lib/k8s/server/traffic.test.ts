import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Writer } from '../traffic/protobuf'

const core = { listServiceForAllNamespaces: vi.fn(), listNamespacedPod: vi.fn(), listNetworkPolicyForAllNamespaces: vi.fn(), listClusterCustomObject: vi.fn(), getAPIVersions: vi.fn() }
let buildOk = true
const forward = vi.fn()
const stream = vi.fn()
vi.mock('./client', () => ({ buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => core } : { ok: false }) }))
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

  it('picks a running, ready pod', () => {
    expect(readyPod([POD('a', false), POD('b', true)])).toBe('b')
    expect(readyPod([{ metadata: { name: 'c' }, status: { phase: 'Pending' } }])).toBeNull()
    expect(readyPod([])).toBeNull()
  })
})
