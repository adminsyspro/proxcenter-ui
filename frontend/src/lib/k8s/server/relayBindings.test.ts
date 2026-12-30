import { beforeEach, describe, expect, it, vi } from 'vitest'

const rbac = {
  readClusterRoleBinding: vi.fn(), createClusterRoleBinding: vi.fn(), deleteClusterRoleBinding: vi.fn(),
  readNamespacedRoleBinding: vi.fn(), createNamespacedRoleBinding: vi.fn(), deleteNamespacedRoleBinding: vi.fn(),
  listClusterRoleBinding: vi.fn(), listRoleBindingForAllNamespaces: vi.fn(),
}
const authz = { createSelfSubjectAccessReview: vi.fn() }
const built = vi.hoisted(() => ({ ok: true }))
vi.mock('@kubernetes/client-node', () => ({ RbacAuthorizationV1Api: class {}, AuthorizationV1Api: class {} }))
vi.mock('./client', () => ({
  buildKubeClient: () => (built.ok ? { ok: true, makeApiClient: (api: { name: string }) => (api.name === 'AuthorizationV1Api' ? authz : rbac) } : { ok: false }),
}))
vi.mock('./registryOps', () => ({ MANAGED_BY: 'proxcenter', MANAGED_BY_LABEL: 'app.kubernetes.io/managed-by' }))

import { canImpersonate, clusterBindingName, ensureClusterBindings, ensureNamespaceBinding, namespaceBindingName, RELAY_LABEL, removeRelayBindings } from './relayBindings'

const apiError = (code: number) => Object.assign(new Error('x'), { code })
const input = {} as any
const labels = { 'app.kubernetes.io/managed-by': 'proxcenter', [RELAY_LABEL]: 'true' }
const binding = (role: string, group: string, over: Record<string, unknown> = {}) => ({
  metadata: { labels }, roleRef: { kind: 'ClusterRole', name: role }, subjects: [{ kind: 'Group', name: group }], ...over,
})

beforeEach(() => {
  built.ok = true
  for (const f of [...Object.values(rbac), ...Object.values(authz)]) f.mockReset().mockResolvedValue({})
  rbac.readClusterRoleBinding.mockRejectedValue(apiError(404))
  rbac.readNamespacedRoleBinding.mockRejectedValue(apiError(404))
})

describe('ensureClusterBindings', () => {
  it('writes the two cluster-wide bindings of the relay groups, marked', async () => {
    expect(await ensureClusterBindings(input)).toEqual({ ok: true, value: true })
    const bodies = rbac.createClusterRoleBinding.mock.calls.map(c => c[0].body)
    expect(bodies).toEqual([
      { metadata: { name: clusterBindingName('cluster-admin'), labels }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ apiGroup: 'rbac.authorization.k8s.io', kind: 'Group', name: 'proxcenter:cluster-admin' }] },
      { metadata: { name: clusterBindingName('view'), labels }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'view' }, subjects: [{ apiGroup: 'rbac.authorization.k8s.io', kind: 'Group', name: 'proxcenter:cluster-view' }] },
    ])
  })

  it('leaves an exact binding alone, and puts back one changed by hand (deleted, written again)', async () => {
    rbac.readClusterRoleBinding
      .mockResolvedValueOnce(binding('cluster-admin', 'proxcenter:cluster-admin'))
      .mockResolvedValueOnce(binding('view', 'proxcenter:cluster-view', { subjects: [{ kind: 'Group', name: 'proxcenter:cluster-view' }, { kind: 'User', name: 'mallory' }] }))
    expect((await ensureClusterBindings(input)).ok).toBe(true)
    expect(rbac.deleteClusterRoleBinding).toHaveBeenCalledTimes(1)
    expect(rbac.deleteClusterRoleBinding).toHaveBeenCalledWith({ name: clusterBindingName('view') })
    expect(rbac.createClusterRoleBinding).toHaveBeenCalledTimes(1)
  })

  it('takes a binding written meanwhile by another replica as done', async () => {
    rbac.createClusterRoleBinding.mockRejectedValue(apiError(409))
    expect((await ensureClusterBindings(input)).ok).toBe(true)
  })

  it('says why it failed', async () => {
    rbac.createClusterRoleBinding.mockRejectedValue(apiError(403))
    expect(await ensureClusterBindings(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    built.ok = false
    expect(await ensureClusterBindings(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})

describe('ensureNamespaceBinding', () => {
  it('binds the group named after the namespace and role, in that namespace only', async () => {
    expect(await ensureNamespaceBinding(input, 'team', 'edit')).toEqual({ ok: true, value: true })
    expect(rbac.createNamespacedRoleBinding).toHaveBeenCalledWith({
      namespace: 'team',
      body: {
        metadata: { name: namespaceBindingName('edit'), namespace: 'team', labels },
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'edit' },
        subjects: [{ apiGroup: 'rbac.authorization.k8s.io', kind: 'Group', name: 'proxcenter:ns:team:edit' }],
      },
    })
  })

  it('says false when the namespace does not exist', async () => {
    rbac.createNamespacedRoleBinding.mockRejectedValue(apiError(404))
    expect(await ensureNamespaceBinding(input, 'gone', 'view')).toEqual({ ok: true, value: false })
  })

  it('reads nothing more when the binding is already right', async () => {
    rbac.readNamespacedRoleBinding.mockResolvedValue(binding('admin', 'proxcenter:ns:team:admin'))
    expect(await ensureNamespaceBinding(input, 'team', 'admin')).toEqual({ ok: true, value: true })
    expect(rbac.createNamespacedRoleBinding).not.toHaveBeenCalled()
  })
})

describe('removeRelayBindings', () => {
  it('deletes every binding with the relay label, and only those', async () => {
    rbac.listClusterRoleBinding.mockResolvedValue({ items: [{ metadata: { name: 'a' } }] })
    rbac.listRoleBindingForAllNamespaces.mockResolvedValue({ items: [{ metadata: { name: 'b', namespace: 'n1' } }, { metadata: { name: 'b', namespace: 'n2' } }] })
    rbac.deleteNamespacedRoleBinding.mockRejectedValueOnce(apiError(404))
    expect(await removeRelayBindings(input)).toEqual({ ok: true, value: 3 })
    const selector = `${RELAY_LABEL}=true,app.kubernetes.io/managed-by=proxcenter`
    expect(rbac.listClusterRoleBinding).toHaveBeenCalledWith({ labelSelector: selector })
    expect(rbac.listRoleBindingForAllNamespaces).toHaveBeenCalledWith({ labelSelector: selector })
    expect(rbac.deleteNamespacedRoleBinding).toHaveBeenCalledWith({ name: 'b', namespace: 'n2' })
  })

  it('says why it failed', async () => {
    rbac.listClusterRoleBinding.mockRejectedValue(apiError(503))
    expect((await removeRelayBindings(input)).ok).toBe(false)
  })
})

describe('canImpersonate', () => {
  it('asks the cluster for impersonating users and groups', async () => {
    authz.createSelfSubjectAccessReview.mockResolvedValue({ status: { allowed: true } })
    expect(await canImpersonate(input)).toEqual({ ok: true, value: true })
    const resources = authz.createSelfSubjectAccessReview.mock.calls.map(c => c[0].body.spec.resourceAttributes)
    expect(resources).toEqual([{ verb: 'impersonate', group: '', resource: 'users' }, { verb: 'impersonate', group: '', resource: 'groups' }])
  })

  it('says no when either is refused', async () => {
    authz.createSelfSubjectAccessReview.mockResolvedValueOnce({ status: { allowed: true } }).mockResolvedValueOnce({ status: { allowed: false } })
    expect(await canImpersonate(input)).toEqual({ ok: true, value: false })
  })

  it('says why it could not ask', async () => {
    authz.createSelfSubjectAccessReview.mockRejectedValue(apiError(401))
    expect((await canImpersonate(input)).ok).toBe(false)
  })
})
