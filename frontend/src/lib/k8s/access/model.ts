// The permissions view: who can do what on a cluster, computed from its RBAC roles and bindings.
// Pure: the server builds it from a snapshot of five lists, the tests from plain objects.
// It sees RBAC only: system:masters, the Node authorizer, webhooks and the groups
// a user gets from authentication are invisible here (the view says so).

import { subjectRef, type AccessSubjectRef } from './subjectKey'

export interface AccessSnapshot {
  clusterRoles: any[]
  clusterRoleBindings: any[]
  roles: any[]
  roleBindings: any[]
  serviceAccounts: any[]
  /** Lists cut at their page limit. */
  truncated: string[]
  /** Lists the cluster refused to give (403). */
  refused: string[]
  /** Lists that could not be read (timeout, error). */
  failed: string[]
}

export interface AccessRule {
  apiGroups: string[]
  resources: string[]
  resourceNames: string[]
  verbs: string[]
  nonResourceURLs: string[]
  sensitive: boolean
}

export interface AccessGrant {
  binding: { kind: 'RoleBinding' | 'ClusterRoleBinding'; name: string; namespace?: string }
  /** missing: the role does not exist; unknown: its list was refused or cut, so it could not be read. */
  role: { kind: 'Role' | 'ClusterRole'; name: string; namespace?: string; missing?: boolean; unknown?: boolean }
  scope: { cluster: true } | { namespace: string }
  /** The implicit group that gives this right, when it is not the subject itself. */
  via?: string
  rules: AccessRule[]
}

export interface AccessSubject extends AccessSubjectRef {
  /** Bindings that name the subject itself. */
  bindings: number
  clusterAdmin: boolean
  sensitive: boolean
  system: boolean
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : [])
/** The read verbs: reading secrets is sensitive, reading most other things is not. */
const SECRET_READ = new Set(['get', 'list', 'watch'])
const EXEC_LIKE = new Set(['pods/exec', 'pods/attach', 'pods/portforward'])
const ESCALATION = new Set(['escalate', 'bind', 'impersonate'])
const SYSTEM_NAMESPACES = new Set(['kube-system', 'kube-public', 'kube-node-lease'])

/** A rule an attacker would want: it reads secrets, runs code in pods, or widens its own rights. */
export function isSensitiveRule(rule: any): boolean {
  const verbs = strings(rule?.verbs)
  const resources = strings(rule?.resources)
  if (verbs.includes('*')) return true
  // Every resource of a group: sensitive when it reaches the core group (secrets) or may change things;
  // a read of a custom API group (Flux adds one to `view`) is not.
  if (resources.includes('*')) {
    const groups = strings(rule?.apiGroups)
    return groups.length === 0 || groups.includes('') || groups.includes('*') || verbs.some(v => !SECRET_READ.has(v))
  }
  if (verbs.some(v => ESCALATION.has(v))) return true
  return resources.some(r => {
    if (r === 'nodes/proxy') return true
    if (r === 'secrets') return verbs.some(v => SECRET_READ.has(v))
    // Before Kubernetes 1.35, `get` was enough to exec over WebSocket.
    if (EXEC_LIKE.has(r)) return verbs.includes('get') || verbs.includes('create')
    if (r === 'pods' || r === 'serviceaccounts/token') return verbs.includes('create')
    return false
  })
}

/** The groups Kubernetes puts every service account or authenticated user in. */
export function implicitGroups(key: string): string[] {
  if (key.startsWith('sa:')) {
    const namespace = key.slice(3).split('/')[0]
    return ['system:serviceaccounts', `system:serviceaccounts:${namespace}`, 'system:authenticated']
  }
  if (key === 'user:system:anonymous') return ['system:unauthenticated']
  if (key.startsWith('user:')) return ['system:authenticated']
  return []
}

function toRules(role: any): AccessRule[] {
  return (role?.rules ?? []).map((r: any) => ({
    apiGroups: strings(r?.apiGroups),
    resources: strings(r?.resources),
    resourceNames: strings(r?.resourceNames),
    verbs: strings(r?.verbs),
    nonResourceURLs: strings(r?.nonResourceURLs),
    sensitive: isSensitiveRule(r),
  }))
}

const nameOf = (o: any) => String(o?.metadata?.name ?? '')
const nsOf = (o: any) => String(o?.metadata?.namespace ?? '')

interface Index {
  /** The grants of each subject key, from the bindings that name it. */
  direct: Map<string, AccessGrant[]>
  /** The subjects the bindings name. */
  named: Map<string, AccessSubjectRef>
  bindingCount: Map<string, number>
}

/** Whether a list was refused or cut: a role absent from it may exist. */
const unreadable = (s: AccessSnapshot, list: string) => s.refused.includes(list) || s.truncated.includes(list) || (s.failed ?? []).includes(list)

function absence(s: AccessSnapshot, role: unknown, isRole: boolean): { missing?: true; unknown?: true } {
  if (role) return {}
  return unreadable(s, isRole ? 'roles' : 'clusterroles') ? { unknown: true } : { missing: true }
}

function grantOf(s: AccessSnapshot, binding: any, cluster: boolean, clusterRoles: Map<string, any>, roles: Map<string, any>): AccessGrant {
  const ns = nsOf(binding)
  const ref = binding?.roleRef ?? {}
  const isRole = ref.kind === 'Role'
  const role = isRole ? roles.get(`${ns}/${ref.name}`) : clusterRoles.get(String(ref.name ?? ''))
  return {
    binding: cluster ? { kind: 'ClusterRoleBinding', name: nameOf(binding) } : { kind: 'RoleBinding', name: nameOf(binding), namespace: ns },
    role: { kind: isRole ? 'Role' : 'ClusterRole', name: String(ref.name ?? ''), ...(isRole ? { namespace: ns } : {}), ...absence(s, role, isRole) },
    scope: cluster ? { cluster: true } : { namespace: ns },
    rules: role ? toRules(role) : [],
  }
}

const cache = new WeakMap<AccessSnapshot, Index>()

function indexOf(s: AccessSnapshot): Index {
  const hit = cache.get(s)
  if (hit) return hit
  const clusterRoles = new Map(s.clusterRoles.map(r => [nameOf(r), r]))
  const roles = new Map(s.roles.map(r => [`${nsOf(r)}/${nameOf(r)}`, r]))
  const index: Index = { direct: new Map(), named: new Map(), bindingCount: new Map() }
  const add = (binding: any, cluster: boolean) => {
    const grant = grantOf(s, binding, cluster, clusterRoles, roles)
    const seen = new Set<string>()
    for (const raw of binding?.subjects ?? []) {
      const ref = subjectRef(raw, cluster ? undefined : nsOf(binding))
      if (!ref || seen.has(ref.key)) continue
      seen.add(ref.key)
      if (!index.named.has(ref.key)) index.named.set(ref.key, ref)
      index.direct.set(ref.key, [...(index.direct.get(ref.key) ?? []), grant])
      index.bindingCount.set(ref.key, (index.bindingCount.get(ref.key) ?? 0) + 1)
    }
  }
  for (const b of s.clusterRoleBindings) add(b, true)
  for (const b of s.roleBindings) add(b, false)
  cache.set(s, index)
  return index
}

/** What a subject may do: the bindings that name it, then those of its implicit groups. */
export function grantsOf(s: AccessSnapshot, key: string): AccessGrant[] {
  const index = indexOf(s)
  const own = index.direct.get(key) ?? []
  const inherited = implicitGroups(key).flatMap(g => (index.direct.get(`group:${g}`) ?? []).map(grant => ({ ...grant, via: g })))
  return [...own, ...inherited]
}

/** The groups every authenticated or anonymous caller is in, and the anonymous user: a right given to them is given to many. */
function isImplicit(ref: AccessSubjectRef): boolean {
  if (ref.kind === 'User') return ref.name === 'system:anonymous'
  return ref.kind === 'Group' && (ref.name === 'system:authenticated' || ref.name === 'system:unauthenticated' || ref.name.startsWith('system:serviceaccounts'))
}

/** Kubernetes' own subjects, hidden by default; an implicit one holding a strong right is never hidden. */
function isSystem(ref: AccessSubjectRef, strong: boolean): boolean {
  if (ref.kind === 'ServiceAccount') return SYSTEM_NAMESPACES.has(ref.namespace ?? '')
  if (isImplicit(ref) && strong) return false
  return ref.name.startsWith('system:')
}

const isClusterAdmin = (g: AccessGrant) => 'cluster' in g.scope && g.role.kind === 'ClusterRole' && g.role.name === 'cluster-admin'

/** Every subject a binding names, and every service account; cluster-admin first, then sensitive, then by key. */
export function listSubjects(s: AccessSnapshot): AccessSubject[] {
  const index = indexOf(s)
  const refs = new Map(index.named)
  for (const sa of s.serviceAccounts) {
    const ref = subjectRef({ kind: 'ServiceAccount', name: nameOf(sa), namespace: nsOf(sa) })
    if (ref && !refs.has(ref.key)) refs.set(ref.key, ref)
  }
  const subjects = [...refs.values()].map(ref => {
    const grants = grantsOf(s, ref.key)
    const clusterAdmin = grants.some(isClusterAdmin)
    const sensitive = grants.some(g => g.rules.some(r => r.sensitive))
    return { ...ref, bindings: index.bindingCount.get(ref.key) ?? 0, clusterAdmin, sensitive, system: isSystem(ref, clusterAdmin || sensitive) }
  })
  return subjects.sort((a, b) => Number(b.clusterAdmin) - Number(a.clusterAdmin) || Number(b.sensitive) - Number(a.sensitive) || a.key.localeCompare(b.key))
}
