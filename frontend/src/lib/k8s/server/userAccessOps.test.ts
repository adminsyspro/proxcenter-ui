import { beforeEach, describe, expect, it, vi } from 'vitest'

const core = {
  readNamespace: vi.fn(), createNamespace: vi.fn(), deleteNamespacedServiceAccount: vi.fn(), createNamespacedServiceAccount: vi.fn(), createNamespacedServiceAccountToken: vi.fn(),
  listNamespacedServiceAccount: vi.fn(), listNamespacedSecret: vi.fn(), deleteNamespacedSecret: vi.fn(),
}
const rbac = {
  listClusterRoleBinding: vi.fn(), listRoleBindingForAllNamespaces: vi.fn(), deleteClusterRoleBinding: vi.fn(), deleteNamespacedRoleBinding: vi.fn(),
  createClusterRoleBinding: vi.fn(), createNamespacedRoleBinding: vi.fn(), replaceClusterRoleBinding: vi.fn(), replaceNamespacedRoleBinding: vi.fn(),
}
const built = vi.hoisted(() => ({ ok: true }))
vi.mock('@kubernetes/client-node', () => ({ CoreV1Api: class {}, RbacAuthorizationV1Api: class {} }))
vi.mock('./client', () => ({
  buildKubeClient: () => (built.ok ? { ok: true, makeApiClient: (api: { name: string }) => (api.name === 'CoreV1Api' ? core : rbac) } : { ok: false }),
}))
vi.mock('./registryOps', () => ({ MANAGED_BY: 'proxcenter', MANAGED_BY_LABEL: 'app.kubernetes.io/managed-by' }))

import { applyGrants, bindingName, enforceUserAccess, issueAccess, removeAccess, USER_ACCESS_GROUP, USER_ACCESS_NAMESPACE } from './userAccessOps'

const apiError = (code: number) => Object.assign(new Error('x'), { code })
const SA = 'pxc-abc'
const crb = (role: string) => ({ metadata: { name: bindingName(SA) }, roleRef: { name: role } })
const rb = (namespace: string, role: string) => ({ metadata: { name: bindingName(SA), namespace }, roleRef: { name: role } })

beforeEach(() => {
  built.ok = true
  for (const f of [...Object.values(core), ...Object.values(rbac)]) f.mockReset().mockResolvedValue({})
  core.readNamespace.mockResolvedValue({ metadata: { labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } } })
  rbac.listClusterRoleBinding.mockResolvedValue({ items: [] })
  rbac.listRoleBindingForAllNamespaces.mockResolvedValue({ items: [] })
  core.createNamespacedServiceAccountToken.mockResolvedValue({ status: { token: 'tok', expirationTimestamp: new Date('2026-12-10T08:00:00Z') } })
})

describe('applyGrants', () => {
  it('removes what is no longer wanted before creating, keeps what is right, replaces a changed role', async () => {
    rbac.listClusterRoleBinding.mockResolvedValue({ items: [crb('cluster-admin')] })
    rbac.listRoleBindingForAllNamespaces.mockResolvedValue({ items: [rb('a', 'edit'), rb('b', 'admin'), rb('gone', 'view')] })
    const order: string[] = []
    rbac.deleteClusterRoleBinding.mockImplementation(async () => { order.push('delete-crb') })
    rbac.deleteNamespacedRoleBinding.mockImplementation(async (a: any) => { order.push(`delete-rb-${a.namespace}`) })
    rbac.createNamespacedRoleBinding.mockImplementation(async (a: any) => { order.push(`create-rb-${a.namespace}`) })
    const r = await applyGrants({} as any, SA, { cluster: null, namespaces: { a: 'edit', b: 'view', c: 'view' } })
    expect(r.ok).toBe(true)
    expect(order).toEqual(['delete-crb', 'delete-rb-b', 'delete-rb-gone', 'create-rb-b', 'create-rb-c'])
    expect(rbac.listClusterRoleBinding).toHaveBeenCalledWith({ labelSelector: 'proxcenter.io/user-access=pxc-abc' })
    expect(rbac.createNamespacedRoleBinding).toHaveBeenCalledWith(expect.objectContaining({
      namespace: 'c',
      body: expect.objectContaining({
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'view' },
        subjects: [{ kind: 'ServiceAccount', name: SA, namespace: USER_ACCESS_NAMESPACE }],
      }),
    }))
  })

  it('binds the whole cluster once, skips a namespace that is gone, and reports a refusal', async () => {
    rbac.createNamespacedRoleBinding.mockRejectedValueOnce(apiError(404))
    expect((await applyGrants({} as any, SA, { cluster: 'view', namespaces: { gone: 'edit' } })).ok).toBe(true)
    expect(rbac.createClusterRoleBinding).toHaveBeenCalledTimes(1)
    rbac.listClusterRoleBinding.mockRejectedValue(apiError(403))
    expect(await applyGrants({} as any, SA, { cluster: 'view', namespaces: {} })).toEqual({ ok: false, errorCode: 'forbidden' })
    built.ok = false
    expect(await applyGrants({} as any, SA, { cluster: 'view', namespaces: {} })).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('issueAccess', () => {
  it('replaces the ServiceAccount (one token at a time), binds before it exists, then asks a token', async () => {
    const order: string[] = []
    core.deleteNamespacedServiceAccount.mockImplementation(async () => { order.push('delete-sa') })
    rbac.createNamespacedRoleBinding.mockImplementation(async () => { order.push('bind') })
    core.createNamespacedServiceAccount.mockImplementation(async () => { order.push('create-sa') })
    core.createNamespacedServiceAccountToken.mockImplementation(async () => { order.push('token'); return { status: { token: 'tok', expirationTimestamp: new Date('2026-12-10T08:00:00Z') } } })
    const r = await issueAccess({} as any, SA, 'ann@lab', { cluster: null, namespaces: { a: 'edit' } }, 8 * 3600)
    expect(r).toEqual({ ok: true, value: { token: 'tok', expiresAt: new Date('2026-12-10T08:00:00Z') } })
    expect(order).toEqual(['delete-sa', 'bind', 'create-sa', 'token'])
    expect(core.createNamespacedServiceAccount).toHaveBeenCalledWith(expect.objectContaining({
      namespace: USER_ACCESS_NAMESPACE,
      body: expect.objectContaining({ automountServiceAccountToken: false, metadata: expect.objectContaining({ annotations: { 'proxcenter.io/user': 'ann@lab' } }) }),
    }))
    expect(core.createNamespacedServiceAccountToken.mock.calls[0][0].body.spec.expirationSeconds).toBe(28800)
  })

  it('creates its namespace at the restricted level when the cluster has none', async () => {
    core.readNamespace.mockRejectedValue(apiError(404))
    await issueAccess({} as any, SA, 'ann@lab', { cluster: 'view', namespaces: {} }, 3600)
    expect(core.createNamespace).toHaveBeenCalledWith({ body: { metadata: { name: USER_ACCESS_NAMESPACE, labels: { 'app.kubernetes.io/managed-by': 'proxcenter', 'pod-security.kubernetes.io/enforce': 'restricted' } } } })
  })

  it('refuses a namespace of that name it did not make: whoever made it may act as the accounts in it', async () => {
    core.readNamespace.mockResolvedValue({ metadata: { labels: { 'proxcenter.io/project': 'web' } } })
    expect(await issueAccess({} as any, SA, 'ann@lab', { cluster: 'view', namespaces: {} }, 3600)).toEqual({ ok: false, errorCode: 'forbidden' })
    expect(core.createNamespacedServiceAccount).not.toHaveBeenCalled()
    expect(core.createNamespacedServiceAccountToken).not.toHaveBeenCalled()
  })

  it('never asks a token shorter than Kubernetes allows, and takes everything out when a step fails', async () => {
    await issueAccess({} as any, SA, 'ann@lab', { cluster: 'view', namespaces: {} }, 60)
    expect(core.createNamespacedServiceAccountToken.mock.calls[0][0].body.spec.expirationSeconds).toBe(600)
    core.deleteNamespacedServiceAccount.mockClear()
    core.createNamespacedServiceAccountToken.mockRejectedValue(apiError(403))
    const r = await issueAccess({} as any, SA, 'ann@lab', { cluster: 'view', namespaces: {} }, 3600)
    expect(r).toEqual({ ok: false, errorCode: 'forbidden' })
    // Once before issuing, once to clean up.
    expect(core.deleteNamespacedServiceAccount).toHaveBeenCalledTimes(2)
    core.createNamespacedServiceAccountToken.mockResolvedValue({ status: {} })
    expect((await issueAccess({} as any, SA, 'ann@lab', { cluster: 'view', namespaces: {} }, 3600)).ok).toBe(false)
  })
})

describe('removeAccess', () => {
  it('deletes the ServiceAccount first, then every binding; a missing one is fine', async () => {
    rbac.listClusterRoleBinding.mockResolvedValue({ items: [crb('view')] })
    rbac.listRoleBindingForAllNamespaces.mockResolvedValue({ items: [rb('a', 'edit')] })
    core.deleteNamespacedServiceAccount.mockRejectedValue(apiError(404))
    expect((await removeAccess({} as any, SA)).ok).toBe(true)
    expect(rbac.deleteClusterRoleBinding).toHaveBeenCalledTimes(1)
    expect(rbac.deleteNamespacedRoleBinding).toHaveBeenCalledWith({ name: bindingName(SA), namespace: 'a' })
    core.deleteNamespacedServiceAccount.mockRejectedValue(apiError(500))
    expect(await removeAccess({} as any, SA)).toEqual({ ok: false, errorCode: 'unreachable' })
  })
})

describe('enforceUserAccess: what the cluster really holds', () => {
  const ours = (sa: string) => ({ kind: 'ServiceAccount', name: sa, namespace: USER_ACCESS_NAMESPACE })
  const labelled = (sa: string, role: string, namespace?: string, subjects: unknown[] = [ours(sa)]) =>
    ({ metadata: { name: bindingName(sa), ...(namespace ? { namespace } : {}), labels: { 'proxcenter.io/user-access': sa } }, roleRef: { kind: 'ClusterRole', name: role }, subjects })
  const foreign = (name: string, subjects: unknown[], namespace?: string) =>
    ({ metadata: { name, ...(namespace ? { namespace } : {}) }, roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects })
  const expected = { [SA]: { cluster: null, namespaces: { web: 'edit' as const, api: 'view' as const } } }

  beforeEach(() => {
    core.listNamespacedServiceAccount.mockResolvedValue({ items: [{ metadata: { name: SA } }, { metadata: { name: 'default' } }] })
    core.listNamespacedSecret.mockResolvedValue({ items: [] })
  })

  it('changes nothing when the cluster holds exactly what ProxCenter says', async () => {
    rbac.listRoleBindingForAllNamespaces.mockResolvedValue({ items: [labelled(SA, 'edit', 'web'), labelled(SA, 'view', 'api')] })
    const r = await enforceUserAccess({} as any, expected)
    expect(r).toEqual({ ok: true, value: { restored: [], foreignRemoved: [], tokenSecretsRemoved: [], orphansRemoved: [], missingAccounts: [] } })
    for (const f of [rbac.deleteClusterRoleBinding, rbac.deleteNamespacedRoleBinding, rbac.createNamespacedRoleBinding, rbac.createClusterRoleBinding, core.deleteNamespacedServiceAccount]) expect(f).not.toHaveBeenCalled()
  })

  it("puts ProxCenter's bindings back: a forged one, a widened one, an extra subject, a missing one", async () => {
    rbac.listClusterRoleBinding.mockResolvedValue({ items: [labelled(SA, 'cluster-admin')] })
    rbac.listRoleBindingForAllNamespaces.mockResolvedValue({ items: [
      labelled(SA, 'edit', 'web', [ours(SA), { kind: 'User', name: 'mallory' }]),
      labelled(SA, 'admin', 'kube-system'),
    ] })
    const r = await enforceUserAccess({} as any, expected)
    expect(r.value?.restored).toEqual([
      `${SA}: cluster/cluster-admin removed`, `${SA}: web/edit removed`, `${SA}: kube-system/admin removed`, `${SA}: web/edit added`, `${SA}: api/view added`,
    ])
    expect(rbac.deleteNamespacedRoleBinding).toHaveBeenCalledWith({ name: bindingName(SA), namespace: 'kube-system' })
    expect(rbac.createNamespacedRoleBinding).toHaveBeenCalledWith(expect.objectContaining({ namespace: 'api' }))
  })

  it('takes ProxCenter\'s accounts out of anybody else\'s bindings, by account, by user name or by group', async () => {
    const other = { kind: 'User', name: 'alice' }
    rbac.listClusterRoleBinding.mockResolvedValue({ items: [
      foreign('escalate', [ours(SA)]),
      foreign('shared', [other, { kind: 'Group', name: USER_ACCESS_GROUP }]),
      foreign('everyone', [{ kind: 'Group', name: 'system:serviceaccounts' }]),
      foreign('unrelated', [other]),
    ] })
    rbac.listRoleBindingForAllNamespaces.mockResolvedValue({ items: [
      labelled(SA, 'edit', 'web'), labelled(SA, 'view', 'api'),
      foreign('as-user', [{ kind: 'User', name: `system:serviceaccount:${USER_ACCESS_NAMESPACE}:${SA}` }, other], 'kube-system'),
      foreign('inside', [other], USER_ACCESS_NAMESPACE),
    ] })
    const r = await enforceUserAccess({} as any, expected)
    expect(r.value?.foreignRemoved).toEqual(['cluster/escalate', 'cluster/shared', 'kube-system/as-user', `${USER_ACCESS_NAMESPACE}/inside`])
    expect(rbac.deleteClusterRoleBinding).toHaveBeenCalledWith({ name: 'escalate' })
    // A binding shared with someone else keeps that one.
    expect(rbac.replaceClusterRoleBinding).toHaveBeenCalledWith({ name: 'shared', body: expect.objectContaining({ subjects: [other] }) })
    expect(rbac.replaceNamespacedRoleBinding).toHaveBeenCalledWith({ name: 'as-user', namespace: 'kube-system', body: expect.objectContaining({ subjects: [other] }) })
    // Anything inside ProxCenter's namespace goes, whoever it names.
    expect(rbac.deleteNamespacedRoleBinding).toHaveBeenCalledWith({ name: 'inside', namespace: USER_ACCESS_NAMESPACE })
    // The cluster's own policy for every ServiceAccount is not ProxCenter's to change.
    expect(rbac.deleteClusterRoleBinding).not.toHaveBeenCalledWith({ name: 'everyone' })
    expect(rbac.deleteClusterRoleBinding).not.toHaveBeenCalledWith({ name: 'unrelated' })
  })

  it('deletes token Secrets and orphan accounts, and names the accounts the cluster lost', async () => {
    core.listNamespacedServiceAccount.mockResolvedValue({ items: [{ metadata: { name: 'pxc-orphan' } }] })
    core.listNamespacedSecret.mockResolvedValue({ items: [{ metadata: { name: 'forever' } }] })
    const r = await enforceUserAccess({} as any, expected)
    expect(r.value).toMatchObject({ orphansRemoved: ['pxc-orphan'], tokenSecretsRemoved: ['forever'], missingAccounts: [SA] })
    expect(core.listNamespacedSecret).toHaveBeenCalledWith(expect.objectContaining({ fieldSelector: 'type=kubernetes.io/service-account-token' }))
    expect(core.deleteNamespacedServiceAccount).toHaveBeenCalledWith({ name: 'pxc-orphan', namespace: USER_ACCESS_NAMESPACE })
    // No binding is written for an account the cluster does not have.
    expect(rbac.createNamespacedRoleBinding).not.toHaveBeenCalled()
  })

  it('reads every page, stops at one call without its namespace, and reports a failure', async () => {
    rbac.listRoleBindingForAllNamespaces
      .mockResolvedValueOnce({ items: [labelled(SA, 'edit', 'web')], metadata: { _continue: 'next' } })
      .mockResolvedValueOnce({ items: [labelled(SA, 'view', 'api')] })
    expect((await enforceUserAccess({} as any, expected)).value?.restored).toEqual([])
    expect(rbac.listRoleBindingForAllNamespaces).toHaveBeenLastCalledWith({ limit: 500, _continue: 'next' })
    rbac.listClusterRoleBinding.mockClear()
    core.listNamespacedServiceAccount.mockRejectedValue(apiError(404))
    expect((await enforceUserAccess({} as any, expected)).value?.missingAccounts).toEqual([SA])
    expect(rbac.listClusterRoleBinding).not.toHaveBeenCalled()
    core.listNamespacedServiceAccount.mockRejectedValue(apiError(403))
    expect(await enforceUserAccess({} as any, expected)).toEqual({ ok: false, errorCode: 'forbidden' })
    built.ok = false
    expect(await enforceUserAccess({} as any, expected)).toEqual({ ok: false, errorCode: 'config' })
  })
})
