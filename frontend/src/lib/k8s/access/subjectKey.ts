// The identity of an RBAC subject, the same whether a binding names a service
// account as a ServiceAccount or as the user "system:serviceaccount:<ns>:<name>".
// Pure: shared by the server and the views.

export type SubjectKind = 'User' | 'Group' | 'ServiceAccount'

export interface AccessSubjectRef {
  kind: SubjectKind
  name: string
  namespace?: string
  /** user:<name>, group:<name> or sa:<namespace>/<name>. */
  key: string
}

const SA_USER_PREFIX = 'system:serviceaccount:'

/** A service account written as a user name, or null. */
function serviceAccountOfUser(name: string): { namespace: string; name: string } | null {
  if (!name.startsWith(SA_USER_PREFIX)) return null
  const parts = name.slice(SA_USER_PREFIX.length).split(':')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  return { namespace: parts[0], name: parts[1] }
}

export function subjectKey(kind: SubjectKind, name: string, namespace?: string): string {
  if (kind === 'ServiceAccount') return `sa:${namespace ?? ''}/${name}`
  if (kind === 'Group') return `group:${name}`
  const sa = serviceAccountOfUser(name)
  return sa ? `sa:${sa.namespace}/${sa.name}` : `user:${name}`
}

/**
 * A subject of a binding with its key. A ServiceAccount without namespace in a
 * RoleBinding belongs to the binding's namespace. Null for an unknown kind.
 */
export function subjectRef(s: { kind?: string; name?: string; namespace?: string }, bindingNamespace?: string): AccessSubjectRef | null {
  const name = String(s?.name ?? '')
  if (s?.kind === 'ServiceAccount') {
    const namespace = s.namespace || bindingNamespace || ''
    return { kind: 'ServiceAccount', name, namespace, key: subjectKey('ServiceAccount', name, namespace) }
  }
  if (s?.kind === 'Group') return { kind: 'Group', name, key: subjectKey('Group', name) }
  if (s?.kind === 'User') {
    const sa = serviceAccountOfUser(name)
    if (sa) return { kind: 'ServiceAccount', name: sa.name, namespace: sa.namespace, key: subjectKey('ServiceAccount', sa.name, sa.namespace) }
    return { kind: 'User', name, key: subjectKey('User', name) }
  }
  return null
}
