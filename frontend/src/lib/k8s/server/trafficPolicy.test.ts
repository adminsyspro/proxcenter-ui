import { describe, it, expect, vi, beforeEach } from 'vitest'

const net = { createNamespacedNetworkPolicy: vi.fn(), readNamespacedNetworkPolicy: vi.fn(), replaceNamespacedNetworkPolicy: vi.fn(), deleteNamespacedNetworkPolicy: vi.fn() }
const traffic = vi.fn()
const workloads = vi.fn()
const clearPolicies = vi.fn()
const clearTraffic = vi.fn()
let buildOk = true
vi.mock('./client', () => ({ buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => net } : { ok: false }) }))
vi.mock('./traffic', () => ({ getTraffic: (...a: any[]) => traffic(...a), clearTrafficCache: () => clearTraffic() }))
vi.mock('./networkPolicies', () => ({ getWorkloads: (...a: any[]) => workloads(...a), clearPolicyCache: () => clearPolicies() }))

import { applyPolicySuggestion, getPolicySuggestion, removeManagedPolicy, toClientBody } from './trafficPolicy'
import type { PolicySuggestion } from '../traffic/suggest'

const input: any = { clusterId: 'c1', credentialVersion: 1 }
const node = (id: string, name: string) => ({ id, kind: 'workload', name, namespace: 'shop', system: false })
const REPORT = {
  sources: ['hubble'], flows: 1, replies: 0, unattributed: 0, lost: 0, truncated: false, coverage: true,
  nodes: [node('a', 'web'), node('b', 'api')],
  edges: [{ id: 'a>b', source: 'a', target: 'b', kind: 'unprotected', flows: 3, dropped: 0, ports: [{ protocol: 'TCP', port: 8080, flows: 3, dropped: 0 }], dropReasons: [], deniedBy: [], remotes: [], services: [], lastSeen: 0 }],
}
const conflict = () => Object.assign(new Error('exists'), { code: 409 })

beforeEach(() => {
  buildOk = true
  for (const f of [...Object.values(net), traffic, workloads, clearPolicies, clearTraffic]) f.mockReset()
  traffic.mockResolvedValue({ ok: true, value: REPORT })
  workloads.mockResolvedValue(new Map([['shop/web', { labels: [], selector: { app: 'web' } }], ['shop/api', { labels: [], selector: { app: 'api' } }]]))
})

async function suggestion(): Promise<PolicySuggestion> {
  const r = await getPolicySuggestion(input, 'shop', 'api')
  return r.value!
}

describe('policy suggestion on the server', () => {
  it('reads the namespace\'s traffic over 24 h and the workloads\' selectors', async () => {
    const r = await getPolicySuggestion(input, 'shop', 'api', new Set(['x']))
    expect(traffic).toHaveBeenCalledWith(input, 'shop', '24h')
    expect(r.value).toMatchObject({ name: 'pxc-api-ingress', allowed: [{ name: 'web', ports: ['TCP/8080'] }] })
    expect(await getPolicySuggestion(input, 'shop', 'ghost')).toEqual({ ok: false, errorCode: 'not_found' })
    workloads.mockResolvedValue(null)
    expect(await getPolicySuggestion(input, 'shop', 'api')).toEqual({ ok: false, errorCode: 'forbidden' })
    traffic.mockResolvedValue({ ok: false, errorCode: 'relay' })
    expect(await getPolicySuggestion(input, 'shop', 'api')).toEqual({ ok: false, errorCode: 'relay' })
    buildOk = false
    expect(await getPolicySuggestion(input, 'shop', 'api')).toEqual({ ok: false, errorCode: 'config' })
  })

  it('creates the policy with its peers named as the client serializes them, and forgets the cached coverage', async () => {
    const s = await suggestion()
    net.createNamespacedNetworkPolicy.mockResolvedValue({})
    expect(await applyPolicySuggestion(input, s)).toEqual({ ok: true, value: { name: 'pxc-api-ingress', replaced: false } })
    const { namespace, body } = net.createNamespacedNetworkPolicy.mock.calls[0][0]
    expect(namespace).toBe('shop')
    expect(body.spec.ingress[0]).toEqual({ _from: [{ podSelector: { matchLabels: { app: 'web' } } }], ports: [{ protocol: 'TCP', port: 8080 }] })
    expect(clearPolicies).toHaveBeenCalled()
    expect(clearTraffic).toHaveBeenCalled()
  })

  it('replaces the one ProxCenter wrote before, never one it did not', async () => {
    const s = await suggestion()
    net.createNamespacedNetworkPolicy.mockRejectedValue(conflict())
    net.readNamespacedNetworkPolicy.mockResolvedValue({ metadata: { resourceVersion: '42', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } } })
    net.replaceNamespacedNetworkPolicy.mockResolvedValue({})
    expect(await applyPolicySuggestion(input, s)).toEqual({ ok: true, value: { name: 'pxc-api-ingress', replaced: true } })
    expect(net.replaceNamespacedNetworkPolicy.mock.calls[0][0].body.metadata.resourceVersion).toBe('42')
    net.readNamespacedNetworkPolicy.mockResolvedValue({ metadata: { resourceVersion: '7', labels: {} } })
    expect(await applyPolicySuggestion(input, s)).toEqual({ ok: false, errorCode: 'foreign_policy' })
    net.readNamespacedNetworkPolicy.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await applyPolicySuggestion(input, s)).toEqual({ ok: false, errorCode: 'forbidden' })
    net.createNamespacedNetworkPolicy.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await applyPolicySuggestion(input, s)).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await applyPolicySuggestion(input, s)).toEqual({ ok: false, errorCode: 'config' })
  })

  it('keeps a rule without peers as it is', () => {
    expect(toClientBody({ spec: { ingress: [{ ports: [] }] } })).toEqual({ spec: { ingress: [{ ports: [] }] } })
    expect(toClientBody({ spec: {} })).toEqual({ spec: { ingress: [] } })
  })

  it('removes only a policy ProxCenter wrote, and only the object it read', async () => {
    const ours = { metadata: { uid: 'u1', resourceVersion: '42', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } } }
    net.readNamespacedNetworkPolicy.mockResolvedValue(ours)
    net.deleteNamespacedNetworkPolicy.mockResolvedValue({})
    expect(await removeManagedPolicy(input, 'shop', 'pxc-api-ingress')).toEqual({ ok: true })
    expect(net.deleteNamespacedNetworkPolicy).toHaveBeenCalledWith({ name: 'pxc-api-ingress', namespace: 'shop', body: { preconditions: { uid: 'u1', resourceVersion: '42' } } })
    expect(clearPolicies).toHaveBeenCalled()
    expect(clearTraffic).toHaveBeenCalled()

    net.deleteNamespacedNetworkPolicy.mockReset()
    net.readNamespacedNetworkPolicy.mockResolvedValue({ metadata: { uid: 'u2', labels: { 'app.kubernetes.io/managed-by': 'Helm' } } })
    expect(await removeManagedPolicy(input, 'shop', 'api-in')).toEqual({ ok: false, errorCode: 'foreign_policy' })
    net.readNamespacedNetworkPolicy.mockResolvedValue({ metadata: { uid: 'u3' } })
    expect(await removeManagedPolicy(input, 'shop', 'api-in')).toEqual({ ok: false, errorCode: 'foreign_policy' })
    expect(net.deleteNamespacedNetworkPolicy).not.toHaveBeenCalled()

    net.readNamespacedNetworkPolicy.mockResolvedValue(ours)
    net.deleteNamespacedNetworkPolicy.mockRejectedValue(conflict())
    expect(await removeManagedPolicy(input, 'shop', 'pxc-api-ingress')).toEqual({ ok: false, errorCode: 'conflict' })
    net.readNamespacedNetworkPolicy.mockRejectedValue(Object.assign(new Error('gone'), { code: 404 }))
    expect(await removeManagedPolicy(input, 'shop', 'pxc-api-ingress')).toEqual({ ok: false, errorCode: 'not_found' })
    buildOk = false
    expect(await removeManagedPolicy(input, 'shop', 'pxc-api-ingress')).toEqual({ ok: false, errorCode: 'config' })
  })
})
