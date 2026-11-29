import { describe, it, expect, vi, beforeEach } from 'vitest'

const api: Record<string, ReturnType<typeof vi.fn>> = {}
for (const m of ['listDeploymentForAllNamespaces', 'listStatefulSetForAllNamespaces', 'listDaemonSetForAllNamespaces', 'listCronJobForAllNamespaces', 'listJobForAllNamespaces', 'listPodForAllNamespaces', 'listNamespace', 'listNetworkPolicyForAllNamespaces', 'listServiceAccountForAllNamespaces', 'listClusterRole', 'listClusterRoleBinding', 'listRoleForAllNamespaces', 'listRoleBindingForAllNamespaces']) api[m] = vi.fn()
let buildOk = true
vi.mock('./client', () => ({ buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => api } : { ok: false }) }))

import { collectClusterInventory, AUDIT_LIST_CAP } from './auditCollect'

const input: any = { clusterId: 'c1', credentialVersion: 1, server: 'https://k:6443', cred: { type: 'token', value: 't' } }
const m = (namespace: string, name: string, extra: Record<string, unknown> = {}) => ({ metadata: { namespace, name, ...extra } })
const spec = { containers: [{ name: 'c' }] }

beforeEach(() => {
  buildOk = true
  for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue({ items: [] })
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
    for (const fn of Object.values(api)) expect(fn).toHaveBeenCalledWith({ limit: AUDIT_LIST_CAP })
  })
  it('fails the collection when one list is refused, config without a client', async () => {
    api.listClusterRole.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await collectClusterInventory(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await collectClusterInventory(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})
