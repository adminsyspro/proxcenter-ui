import { describe, expect, it } from 'vitest'
import { grantsOf, implicitGroups, isSensitiveRule, listSubjects, type AccessSnapshot } from './model'

const rule = (verbs: string[], resources: string[], extra: Record<string, unknown> = {}) => ({ apiGroups: [''], verbs, resources, ...extra })
const meta = (name: string, namespace?: string) => ({ metadata: { name, ...(namespace ? { namespace } : {}) } })

function snapshot(over: Partial<AccessSnapshot> = {}): AccessSnapshot {
  return {
    clusterRoles: [
      { ...meta('cluster-admin'), rules: [rule(['*'], ['*'])] },
      { ...meta('edit'), rules: [rule(['get', 'list', 'create', 'delete'], ['pods', 'services'])] },
      { ...meta('view'), rules: [rule(['get', 'list'], ['pods'])] },
    ],
    clusterRoleBindings: [],
    roles: [],
    roleBindings: [],
    serviceAccounts: [],
    truncated: [],
    refused: [],
    failed: [],
    ...over,
  }
}

describe('isSensitiveRule', () => {
  it('flags wildcards, escalation verbs, secrets, exec-like subresources, pod and token creation, node proxy', () => {
    for (const r of [
      rule(['*'], ['pods']), rule(['get'], ['*']), rule(['escalate'], ['roles']), rule(['bind'], ['clusterroles']), rule(['impersonate'], ['users']),
      rule(['get'], ['secrets']), rule(['list'], ['secrets']), rule(['watch'], ['secrets']),
      rule(['get'], ['pods/exec']), rule(['create'], ['pods/attach']), rule(['get'], ['pods/portforward']),
      rule(['create'], ['pods']), rule(['create'], ['serviceaccounts/token']), rule(['get'], ['nodes/proxy']),
    ]) expect(isSensitiveRule(r), JSON.stringify(r)).toBe(true)
  })

  it('flags a resource wildcard that reaches the core group or writes, not a read of a custom API group', () => {
    expect(isSensitiveRule({ apiGroups: ['source.toolkit.fluxcd.io'], resources: ['*'], verbs: ['get', 'list', 'watch'] })).toBe(false)
    expect(isSensitiveRule({ apiGroups: ['source.toolkit.fluxcd.io'], resources: ['*'], verbs: ['delete'] })).toBe(true)
    expect(isSensitiveRule({ apiGroups: [''], resources: ['*'], verbs: ['get'] })).toBe(true)
    expect(isSensitiveRule({ apiGroups: ['*'], resources: ['*'], verbs: ['list'] })).toBe(true)
  })

  it('leaves plain reads alone', () => {
    expect(isSensitiveRule(rule(['get', 'list'], ['pods']))).toBe(false)
    expect(isSensitiveRule(rule(['update'], ['secrets']))).toBe(false)
  })
})

describe('implicitGroups', () => {
  it('knows the groups every service account and user is in', () => {
    expect(implicitGroups('sa:ci/a')).toEqual(['system:serviceaccounts', 'system:serviceaccounts:ci', 'system:authenticated'])
    expect(implicitGroups('user:alice')).toEqual(['system:authenticated'])
    expect(implicitGroups('group:devs')).toEqual([])
  })
})

describe('listSubjects', () => {
  const s = snapshot({
    clusterRoleBindings: [
      { ...meta('admins'), roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'User', name: 'alice' }] },
      { ...meta('sa-view'), roleRef: { kind: 'ClusterRole', name: 'view' }, subjects: [{ kind: 'User', name: 'system:serviceaccount:ci:a' }] },
      { ...meta('nodes'), roleRef: { kind: 'ClusterRole', name: 'view' }, subjects: [{ kind: 'Group', name: 'system:nodes' }] },
    ],
    roleBindings: [{ ...meta('deployer', 'ci'), roleRef: { kind: 'ClusterRole', name: 'edit' }, subjects: [{ kind: 'ServiceAccount', name: 'a' }, { kind: 'Group', name: 'devs' }] }],
    serviceAccounts: [meta('a', 'ci'), meta('idle', 'ci'), meta('coredns', 'kube-system')],
  })

  it('merges the two spellings of a service account and counts its bindings', () => {
    const subjects = listSubjects(s)
    const a = subjects.filter(x => x.key === 'sa:ci/a')
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ kind: 'ServiceAccount', name: 'a', namespace: 'ci', bindings: 2 })
  })

  it('lists service accounts without binding, flags cluster-admin, sensitive and system subjects', () => {
    const by = Object.fromEntries(listSubjects(s).map(x => [x.key, x]))
    expect(by['sa:ci/idle']).toMatchObject({ bindings: 0, clusterAdmin: false, sensitive: false, system: false })
    expect(by['user:alice']).toMatchObject({ clusterAdmin: true, sensitive: true, system: false })
    expect(by['sa:ci/a'].sensitive).toBe(true)
    expect(by['group:system:nodes'].system).toBe(true)
    expect(by['sa:kube-system/coredns'].system).toBe(true)
  })

  it('puts cluster-admin first, then sensitive subjects, then by name', () => {
    const keys = listSubjects(s).map(x => x.key)
    expect(keys[0]).toBe('user:alice')
    expect(keys.indexOf('sa:ci/a')).toBeLessThan(keys.indexOf('sa:ci/idle'))
  })
})

describe('grantsOf', () => {
  it('scopes a RoleBinding to its namespace even when it grants a ClusterRole', () => {
    const s = snapshot({ roleBindings: [{ ...meta('deployer', 'ci'), roleRef: { kind: 'ClusterRole', name: 'edit' }, subjects: [{ kind: 'ServiceAccount', name: 'a', namespace: 'ci' }] }] })
    const g = grantsOf(s, 'sa:ci/a')
    expect(g).toHaveLength(1)
    expect(g[0]).toMatchObject({ binding: { kind: 'RoleBinding', name: 'deployer', namespace: 'ci' }, role: { kind: 'ClusterRole', name: 'edit' }, scope: { namespace: 'ci' } })
    expect(g[0].rules[0]).toMatchObject({ verbs: ['get', 'list', 'create', 'delete'], resources: ['pods', 'services'], sensitive: true })
  })

  it('gives a ClusterRoleBinding the whole cluster', () => {
    const s = snapshot({ clusterRoleBindings: [{ ...meta('ro'), roleRef: { kind: 'ClusterRole', name: 'view' }, subjects: [{ kind: 'Group', name: 'devs' }] }] })
    expect(grantsOf(s, 'group:devs')[0].scope).toEqual({ cluster: true })
  })

  it('keeps a binding to a missing role, without rules', () => {
    const s = snapshot({ roleBindings: [{ ...meta('ghost', 'ci'), roleRef: { kind: 'Role', name: 'gone' }, subjects: [{ kind: 'User', name: 'bob' }] }] })
    expect(grantsOf(s, 'user:bob')[0]).toMatchObject({ role: { kind: 'Role', name: 'gone', namespace: 'ci', missing: true }, rules: [] })
  })

  it('adds what a service account gets through its implicit groups, saying which group', () => {
    const s = snapshot({ clusterRoleBindings: [{ ...meta('all-sa'), roleRef: { kind: 'ClusterRole', name: 'view' }, subjects: [{ kind: 'Group', name: 'system:serviceaccounts:ci' }] }] })
    const g = grantsOf(s, 'sa:ci/a')
    expect(g).toHaveLength(1)
    expect(g[0].via).toBe('system:serviceaccounts:ci')
    expect(grantsOf(s, 'sa:other/a')).toEqual([])
  })

  it('reads a namespace-less ServiceAccount subject in the RoleBinding namespace', () => {
    const s = snapshot({
      roles: [{ ...meta('reader', 'ci'), rules: [rule(['get'], ['configmaps'])] }],
      roleBindings: [{ ...meta('r', 'ci'), roleRef: { kind: 'Role', name: 'reader' }, subjects: [{ kind: 'ServiceAccount', name: 'a' }] }],
    })
    expect(grantsOf(s, 'sa:ci/a')[0]).toMatchObject({ role: { kind: 'Role', name: 'reader', namespace: 'ci' }, scope: { namespace: 'ci' } })
  })
})

describe('review fixes', () => {
  it('flags cluster-admin inherited through an implicit group, and shows such a group', () => {
    const s = snapshot({
      clusterRoleBindings: [{ ...meta('oops'), roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'Group', name: 'system:serviceaccounts' }] }],
      serviceAccounts: [meta('a', 'ci')],
    })
    const by = Object.fromEntries(listSubjects(s).map(x => [x.key, x]))
    expect(by['sa:ci/a'].clusterAdmin).toBe(true)
    expect(by['group:system:serviceaccounts']).toMatchObject({ clusterAdmin: true, system: false })
  })

  it('keeps an implicit group with only its default rights among the system subjects', () => {
    const s = snapshot({
      clusterRoles: [...snapshot().clusterRoles, { ...meta('system:discovery'), rules: [{ nonResourceURLs: ['/api'], verbs: ['get'] }] }],
      clusterRoleBindings: [{ ...meta('system:discovery'), roleRef: { kind: 'ClusterRole', name: 'system:discovery' }, subjects: [{ kind: 'Group', name: 'system:authenticated' }] }],
    })
    expect(listSubjects(s).find(x => x.key === 'group:system:authenticated')?.system).toBe(true)
  })

  it('puts the anonymous user in system:unauthenticated', () => {
    expect(implicitGroups('user:system:anonymous')).toEqual(['system:unauthenticated'])
  })

  it('says a role could not be read, not that it is missing, when its list was refused or cut', () => {
    const base = { roleBindings: [{ ...meta('b', 'ci'), roleRef: { kind: 'ClusterRole', name: 'edit' }, subjects: [{ kind: 'User', name: 'bob' }] }] }
    const refused = grantsOf(snapshot({ ...base, clusterRoles: [], refused: ['clusterroles'] }), 'user:bob')[0]
    expect(refused.role).toMatchObject({ name: 'edit', unknown: true })
    expect(refused.role.missing).toBeUndefined()
    const cut = grantsOf(snapshot({ ...base, clusterRoles: [], truncated: ['clusterroles'] }), 'user:bob')[0]
    expect(cut.role.unknown).toBe(true)
    expect(grantsOf(snapshot({ ...base, clusterRoles: [] }), 'user:bob')[0].role.missing).toBe(true)
  })
})
