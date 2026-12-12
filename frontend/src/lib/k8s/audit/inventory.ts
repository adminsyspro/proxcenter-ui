// What the audit reads from a cluster, reduced to what the checks look at.
// Workloads are pod templates (of a controller, or of a pod no controller
// owns), so a Deployment of three replicas counts once.

export type WorkloadKind = 'Deployment' | 'StatefulSet' | 'DaemonSet' | 'CronJob' | 'Job' | 'Pod'

export interface AuditWorkload {
  kind: WorkloadKind
  namespace: string
  name: string
  /** The pod spec of the template. */
  spec: any
}

export interface AuditNamespace {
  name: string
  labels: Record<string, string>
}

export interface AuditRule {
  verbs?: string[]
  resources?: string[]
  apiGroups?: string[]
  nonResourceURLs?: string[]
}

export interface AuditRole {
  kind: 'ClusterRole' | 'Role'
  namespace?: string
  name: string
  rules: AuditRule[]
}

export interface AuditBinding {
  kind: 'ClusterRoleBinding' | 'RoleBinding'
  namespace?: string
  name: string
  roleRef: { kind: string; name: string }
  subjects: { kind: string; name: string; namespace?: string }[]
}

export interface ClusterInventory {
  workloads: AuditWorkload[]
  namespaces: AuditNamespace[]
  /** Namespaces holding at least one NetworkPolicy. */
  networkPolicyNamespaces: string[]
  serviceAccounts: { namespace: string; name: string; automount?: boolean }[]
  roles: AuditRole[]
  bindings: AuditBinding[]
  /** Lists cut at their cap: the checks reading them say they are incomplete. */
  truncated: string[]
  /** Whether the API server enforces NodeRestriction (absent: not read). */
  nodeRestriction?: NodeRestrictionResult
}

/** Why NodeRestriction could not be told. */
export type NodeRestrictionUnknown = 'no_apiserver_pod' | 'impersonation_denied' | 'not_authorized' | 'no_node' | 'error'

export type NodeRestrictionResult =
  | { state: 'enabled' | 'disabled'; source: 'flags' | 'probe' }
  | { state: 'unknown'; reason: NodeRestrictionUnknown }

/** Namespaces of the control plane and add-ons the distributions install: not judged. */
export const SYSTEM_NAMESPACES = new Set(['kube-system', 'kube-public', 'kube-node-lease'])

export function isSystemNamespace(ns: string | undefined): boolean {
  return !!ns && SYSTEM_NAMESPACES.has(ns)
}

/** Roles and bindings Kubernetes itself creates. */
export function isSystemName(name: string): boolean {
  return name.startsWith('system:')
}
