// Demo RBAC of a cluster for the Permissions view: a few roles and bindings run
// through the real model, so the view shows what it would on a real cluster.

import { grantsOf, listSubjects, type AccessSnapshot } from '@/lib/k8s/access/model'

const meta = (name: string, namespace?: string) => ({ metadata: namespace ? { name, namespace } : { name } })
const rule = (apiGroups: string[], resources: string[], verbs: string[]) => ({ apiGroups, resources, verbs })
const READ = ['get', 'list', 'watch']
const WRITE = [...READ, 'create', 'update', 'patch', 'delete']
const sa = (name: string, namespace: string) => ({ kind: 'ServiceAccount', name, namespace })
const user = (name: string) => ({ kind: 'User', apiGroup: 'rbac.authorization.k8s.io', name })
const group = (name: string) => ({ kind: 'Group', apiGroup: 'rbac.authorization.k8s.io', name })
const crb = (name: string, role: string, subjects: any[]) => ({ ...meta(name), roleRef: { kind: 'ClusterRole', name: role }, subjects })
const rb = (name: string, namespace: string, kind: 'Role' | 'ClusterRole', role: string, subjects: any[]) => ({ ...meta(name, namespace), roleRef: { kind, name: role }, subjects })

const CLUSTER_ROLES = [
  { ...meta('cluster-admin'), rules: [rule(['*'], ['*'], ['*'])] },
  { ...meta('admin'), rules: [rule(['', 'apps', 'batch'], ['pods', 'deployments', 'services', 'configmaps', 'secrets', 'jobs'], WRITE), rule(['rbac.authorization.k8s.io'], ['roles', 'rolebindings'], WRITE)] },
  { ...meta('edit'), rules: [rule(['', 'apps', 'batch'], ['pods', 'deployments', 'services', 'configmaps', 'secrets', 'jobs'], WRITE)] },
  { ...meta('view'), rules: [rule(['', 'apps', 'batch'], ['pods', 'deployments', 'services', 'configmaps', 'jobs'], READ)] },
  { ...meta('argocd-application-controller'), rules: [rule(['*'], ['*'], ['*'])] },
  { ...meta('cert-manager-controller-certificates'), rules: [rule(['cert-manager.io'], ['certificates', 'certificaterequests'], WRITE), rule([''], ['secrets'], WRITE)] },
  { ...meta('proxmox-csi-controller'), rules: [rule([''], ['persistentvolumes', 'persistentvolumeclaims'], WRITE), rule(['storage.k8s.io'], ['volumeattachments', 'storageclasses'], WRITE)] },
  { ...meta('kube-prometheus-stack-prometheus'), rules: [rule([''], ['nodes', 'nodes/metrics', 'services', 'endpoints', 'pods'], READ)] },
  { ...meta('opencost'), rules: [rule(['', 'apps'], ['nodes', 'pods', 'deployments', 'persistentvolumes', 'namespaces'], READ)] },
]

const CLUSTER_ROLE_BINDINGS = [
  crb('platform-admins', 'cluster-admin', [group('platform-team'), user('ops-oncall@acme.internal')]),
  crb('velero', 'cluster-admin', [sa('velero', 'velero')]),
  crb('argocd-application-controller', 'argocd-application-controller', [sa('argocd-application-controller', 'argocd')]),
  crb('cert-manager-controller-certificates', 'cert-manager-controller-certificates', [sa('cert-manager', 'cert-manager')]),
  crb('proxmox-csi-controller', 'proxmox-csi-controller', [sa('proxmox-csi-plugin-controller', 'csi-proxmox')]),
  crb('kube-prometheus-stack-prometheus', 'kube-prometheus-stack-prometheus', [sa('kube-prometheus-stack-prometheus', 'monitoring')]),
  crb('opencost', 'opencost', [sa('opencost', 'opencost')]),
  crb('developers-view', 'view', [group('developers')]),
]

const ROLES = [
  { ...meta('ledger-secrets', 'payments'), rules: [rule([''], ['secrets'], ['get'])] },
  { ...meta('reporting-runner', 'reporting'), rules: [rule(['batch'], ['jobs'], WRITE), rule([''], ['pods', 'pods/log'], READ)] },
]

const ROLE_BINDINGS = [
  rb('team-shop-edit', 'shop', 'ClusterRole', 'edit', [group('team-shop')]),
  rb('team-shop-owner', 'shop', 'ClusterRole', 'admin', [user('shop-lead@acme.internal')]),
  rb('team-payments-admin', 'payments', 'ClusterRole', 'admin', [group('team-payments')]),
  rb('ledger-secrets', 'payments', 'Role', 'ledger-secrets', [sa('ledger-worker', 'payments')]),
  rb('reporting-runner', 'reporting', 'Role', 'reporting-runner', [sa('reporting-batch', 'reporting')]),
  rb('auditors-view', 'payments', 'ClusterRole', 'view', [group('auditors')]),
]

const SERVICE_ACCOUNTS = [
  ...['default', 'storefront', 'checkout', 'catalog-api'].map(n => meta(n, 'shop')),
  ...['default', 'payments-api', 'ledger-worker'].map(n => meta(n, 'payments')),
  ...['default', 'reporting-batch'].map(n => meta(n, 'reporting')),
  meta('velero', 'velero'), meta('argocd-application-controller', 'argocd'), meta('cert-manager', 'cert-manager'),
  meta('proxmox-csi-plugin-controller', 'csi-proxmox'), meta('kube-prometheus-stack-prometheus', 'monitoring'), meta('opencost', 'opencost'),
  meta('coredns', 'kube-system'), meta('metrics-server', 'kube-system'),
]

const SNAPSHOT: AccessSnapshot = {
  clusterRoles: CLUSTER_ROLES, clusterRoleBindings: CLUSTER_ROLE_BINDINGS, roles: ROLES, roleBindings: ROLE_BINDINGS,
  serviceAccounts: SERVICE_ACCOUNTS, truncated: [], refused: [], failed: [],
}

/** The access route's answer: every subject, or one subject and its grants. */
export function demoAccess(subject: string | null) {
  const subjects = listSubjects(SNAPSHOT)
  const lists = { truncated: [], refused: [], failed: [] }
  if (subject === null) return { subjects, ...lists }
  return { subject: subjects.find(s => s.key === subject) ?? null, grants: grantsOf(SNAPSHOT, subject), ...lists }
}
