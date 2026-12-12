import { describe, it, expect, vi, beforeEach } from 'vitest'

const api: Record<string, ReturnType<typeof vi.fn>> = {}
for (const m of ['listNamespacedPod', 'listNode', 'listDeploymentForAllNamespaces', 'listStatefulSetForAllNamespaces', 'listDaemonSetForAllNamespaces', 'listCronJobForAllNamespaces', 'listJobForAllNamespaces', 'listPodForAllNamespaces', 'listNamespace', 'listNetworkPolicyForAllNamespaces', 'listServiceAccountForAllNamespaces', 'listClusterRole', 'listClusterRoleBinding', 'listRoleForAllNamespaces', 'listRoleBindingForAllNamespaces']) api[m] = vi.fn()
let buildOk = true
vi.mock('./client', () => ({ buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => api, kc: { fake: true } } : { ok: false }) }))
const probeMock = vi.fn()
vi.mock('./nodeProbe', () => ({ probeNodeRestriction: (...a: any[]) => probeMock(...a) }))

import { collectClusterInventory, AUDIT_LIST_CAP } from './auditCollect'

const input: any = { clusterId: 'c1', credentialVersion: 1, server: 'https://k:6443', cred: { type: 'token', value: 't' } }
const m = (namespace: string, name: string, extra: Record<string, unknown> = {}) => ({ metadata: { namespace, name, ...extra } })
const spec = { containers: [{ name: 'c' }] }

beforeEach(() => {
  buildOk = true
  for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue({ items: [] })
  probeMock.mockReset().mockResolvedValue({ state: 'enabled', source: 'probe' })
})

describe('collectClusterInventory', () => {
  it('reads every list once, capped, and turns them into the audit inventory', async () => {
    api.listDeploymentForAllNamespaces.mockResolvedValue({ items: [{ ...m('shop', 'web'), spec: { template: { spec } } }] })
    api.listCronJobForAllNamespaces.mockResolvedValue({ items: [{ ...m('ops', 'nightly'), spec: { jobTemplate: { spec: { template: { spec } } } } }] })
    api.listJobForAllNamespaces.mockResolvedValue({ items: [{ ...m('ops', 'nightly-1', { ownerReferences: [{ kind: 'CronJob' }] }), spec: { template: { spec } } }, { ...m('ops', 'migrate'), spec: { template: { spec } } }] })
    api.listPodForAllNamespaces.mockResolvedValue({ items: [{ ...m('shop', 'web-1', { ownerReferences: [{ kind: 'ReplicaSet' }] }), spec }, { ...m('shop', 'debug'), spec }], metadata: { _continue: 'x' } })
    api.listNamespace.mockResolvedValue({ items: [{ metadata: { name: 'shop', labels: { a: 'b' } } }] })
    api.listNetworkPolicyForAllNamespaces.mockResolvedValue({ items: [m('shop', 'deny'), m('shop', 'allow')] })
    api.listServiceAccountForAllNamespaces.mockResolvedValue({ items: [{ ...m('shop', 'default'), automountServiceAccountToken: false }, m('shop', 'app')] })
    api.listClusterRole.mockResolvedValue({ items: [{ metadata: { name: 'r' }, rules: [{ verbs: ['*'] }] }] })
    api.listRoleForAllNamespaces.mockResolvedValue({ items: [{ ...m('shop', 'local') }] })
    api.listClusterRoleBinding.mockResolvedValue({ items: [{ metadata: { name: 'b' }, roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'User', name: 'u' }] }] })
    api.listRoleBindingForAllNamespaces.mockResolvedValue({ items: [{ ...m('shop', 'rb'), roleRef: { kind: 'Role', name: 'local' } }] })
    const r = await collectClusterInventory(input)
    expect(r.ok).toBe(true)
    const v = r.value!
    expect(v.workloads.map(w => `${w.kind}/${w.namespace}/${w.name}`)).toEqual(['Deployment/shop/web', 'CronJob/ops/nightly', 'Job/ops/migrate', 'Pod/shop/debug'])
    expect(v.workloads[0].spec).toBe(spec)
    expect(v.namespaces).toEqual([{ name: 'shop', labels: { a: 'b' } }])
    expect(v.networkPolicyNamespaces).toEqual(['shop'])
    expect(v.serviceAccounts).toEqual([{ namespace: 'shop', name: 'default', automount: false }, { namespace: 'shop', name: 'app' }])
    expect(v.roles).toEqual([{ kind: 'ClusterRole', name: 'r', rules: [{ verbs: ['*'] }] }, { kind: 'Role', namespace: 'shop', name: 'local', rules: [] }])
    expect(v.bindings).toEqual([
      { kind: 'ClusterRoleBinding', name: 'b', roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'User', name: 'u' }] },
      { kind: 'RoleBinding', namespace: 'shop', name: 'rb', roleRef: { kind: 'Role', name: 'local' }, subjects: [] },
    ])
    expect(v.truncated).toEqual(['pods'])
    for (const [name, fn] of Object.entries(api)) if (name !== 'listNamespacedPod' && name !== 'listNode') expect(fn, name).toHaveBeenCalledWith({ limit: AUDIT_LIST_CAP })
  })
  it('fails the collection when one list is refused, config without a client', async () => {
    api.listClusterRole.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await collectClusterInventory(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await collectClusterInventory(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('collectClusterInventory: NodeRestriction', () => {
  const apiserver = (flag: string) => ({ items: [{ spec: { containers: [{ name: 'kube-apiserver', command: ['kube-apiserver', flag] }] } }] })

  it('reads the API server pods of kube-system, without probing', async () => {
    api.listNamespacedPod.mockResolvedValue(apiserver('--enable-admission-plugins=NodeRestriction'))
    const r = await collectClusterInventory(input, { activeProbe: true })
    expect(api.listNamespacedPod).toHaveBeenCalledWith({ namespace: 'kube-system', labelSelector: 'component=kube-apiserver', limit: 20 })
    expect(r.value?.nodeRestriction).toEqual({ state: 'enabled', source: 'flags' })
    expect(probeMock).not.toHaveBeenCalled()
    expect(api.listNode).not.toHaveBeenCalled()
  })

  it('without an API server pod and without the probe, cannot tell', async () => {
    const r = await collectClusterInventory(input)
    expect(r.value?.nodeRestriction).toEqual({ state: 'unknown', reason: 'no_apiserver_pod' })
    expect(api.listNode).not.toHaveBeenCalled()
    expect(probeMock).not.toHaveBeenCalled()
  })

  it('probes as the first node when allowed', async () => {
    api.listNode.mockResolvedValue({ items: [{ metadata: { name: 'cp1' } }] })
    const r = await collectClusterInventory(input, { activeProbe: true })
    expect(api.listNode).toHaveBeenCalledWith({ limit: 1 })
    expect(probeMock).toHaveBeenCalledWith({ fake: true }, 'cp1')
    expect(r.value?.nodeRestriction).toEqual({ state: 'enabled', source: 'probe' })
  })

  it('cannot probe a cluster without node, and a failing probe never fails the audit', async () => {
    expect((await collectClusterInventory(input, { activeProbe: true })).value?.nodeRestriction).toEqual({ state: 'unknown', reason: 'no_node' })
    api.listNode.mockResolvedValue({ items: [{ metadata: { name: 'cp1' } }] })
    probeMock.mockRejectedValue(new Error('boom'))
    const r = await collectClusterInventory(input, { activeProbe: true })
    expect(r.ok).toBe(true)
    expect(r.value?.nodeRestriction).toEqual({ state: 'unknown', reason: 'error' })
  })

  it('cannot tell when the API server pods cannot be read', async () => {
    api.listNamespacedPod.mockRejectedValue(Object.assign(new Error('no'), { code: 403 }))
    const r = await collectClusterInventory(input)
    expect(r.ok).toBe(true)
    expect(r.value?.nodeRestriction).toEqual({ state: 'unknown', reason: 'error' })
  })

  it('falls back to the k8s-app label some distributions put on the API server pod', async () => {
    api.listNamespacedPod.mockImplementation(async (q: { labelSelector: string }) => (q.labelSelector === 'k8s-app=kube-apiserver' ? apiserver('--enable-admission-plugins=NodeRestriction') : { items: [] }))
    const r = await collectClusterInventory(input)
    expect(api.listNamespacedPod).toHaveBeenCalledWith({ namespace: 'kube-system', labelSelector: 'k8s-app=kube-apiserver', limit: 20 })
    expect(r.value?.nodeRestriction).toEqual({ state: 'enabled', source: 'flags' })
  })

  it('never waits on a probe that does not answer', async () => {
    vi.useFakeTimers()
    api.listNode.mockResolvedValue({ items: [{ metadata: { name: 'cp1' } }] })
    probeMock.mockImplementation(() => new Promise(() => {}))
    const p = collectClusterInventory(input, { activeProbe: true })
    await vi.advanceTimersByTimeAsync(60_000)
    const r = await p
    vi.useRealTimers()
    expect(r.value?.nodeRestriction).toEqual({ state: 'unknown', reason: 'error' })
  })
})
