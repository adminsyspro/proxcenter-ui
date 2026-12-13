// What the kubectl relay needs in a cluster: ProxCenter's own credential
// allowed to impersonate, and the bindings that give the relay's groups
// Kubernetes' built-in roles. The groups name what they give
// (`proxcenter:cluster-admin`, `proxcenter:ns:<namespace>:<role>`), and only
// the relay hands them out: a binding stays harmless while nobody is given
// its group. Every object carries ProxCenter's mark and the relay label, so
// turning the relay off finds and deletes them all.

import { AuthorizationV1Api, RbacAuthorizationV1Api, type V1ClusterRoleBinding, type V1RoleBinding } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { MANAGED_BY, MANAGED_BY_LABEL } from './registryOps'
import { CLUSTER_GROUPS, namespaceGroup } from '../relay/identity'
import type { ClusterRole, NamespaceRole } from '../userAccess/plan'

export const RELAY_LABEL = 'proxcenter.io/kubectl-relay'
const RBAC_GROUP = 'rbac.authorization.k8s.io'
const PER_CALL_TIMEOUT_MS = 10_000

type OpResult<T> = { ok: boolean; errorCode?: K8sErrorCode; value?: T }

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

const LABELS = { [MANAGED_BY_LABEL]: MANAGED_BY, [RELAY_LABEL]: 'true' }
const LABEL_SELECTOR = `${RELAY_LABEL}=true,${MANAGED_BY_LABEL}=${MANAGED_BY}`

export const clusterBindingName = (role: ClusterRole) => `proxcenter:kubectl-relay:${role}`
export const namespaceBindingName = (role: NamespaceRole) => `proxcenter:kubectl-relay:${role}`

const roleRef = (name: string) => ({ apiGroup: RBAC_GROUP, kind: 'ClusterRole', name })
const groupSubject = (name: string) => [{ apiGroup: RBAC_GROUP, kind: 'Group', name }]

type Binding = { metadata?: { labels?: Record<string, string> }; roleRef?: { kind?: string; name?: string }; subjects?: { kind?: string; name?: string }[] }

/** Whether a binding found in the cluster is exactly the one the relay writes. */
function exact(b: Binding, role: string, group: string): boolean {
  const s = b.subjects ?? []
  return b.metadata?.labels?.[RELAY_LABEL] === 'true' && b.roleRef?.kind === 'ClusterRole' && b.roleRef?.name === role &&
    s.length === 1 && s[0].kind === 'Group' && s[0].name === group
}

function clients(input: BuildKubeClientInput): { rbac: RbacAuthorizationV1Api; authz: AuthorizationV1Api } | null {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return null
  return { rbac: built.makeApiClient(RbacAuthorizationV1Api), authz: built.makeApiClient(AuthorizationV1Api) }
}

/**
 * Writes a binding, or puts it back when it exists but differs (a role
 * reference cannot change: deleted and written again). Absent namespace: false.
 */
async function ensure<B extends Binding>(
  read: () => Promise<B>, create: () => Promise<unknown>, remove: () => Promise<unknown>, role: string, group: string,
): Promise<boolean> {
  try {
    if (exact(await withDeadline(read()), role, group)) return true
    await withDeadline(remove())
  } catch (err) {
    if (classifyK8sError(err) !== 'not_found') throw err
  }
  try {
    await withDeadline(create())
    return true
  } catch (err) {
    const code = classifyK8sError(err)
    // Written meanwhile by another replica: what it wrote is the same.
    if (code === 'conflict') return true
    // The namespace does not exist (or no longer): nothing to bind there.
    if (code === 'not_found') return false
    throw err
  }
}

async function ensureCluster(rbac: RbacAuthorizationV1Api, role: ClusterRole): Promise<void> {
  const name = clusterBindingName(role)
  const group = CLUSTER_GROUPS[role]
  const body: V1ClusterRoleBinding = { metadata: { name, labels: LABELS }, roleRef: roleRef(role), subjects: groupSubject(group) }
  await ensure(
    () => rbac.readClusterRoleBinding({ name }),
    () => rbac.createClusterRoleBinding({ body }),
    () => rbac.deleteClusterRoleBinding({ name }),
    role, group,
  )
}

/** The two cluster-wide bindings: `proxcenter:cluster-admin` and `proxcenter:cluster-view`. */
export async function ensureClusterBindings(input: BuildKubeClientInput): Promise<OpResult<true>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    await ensureCluster(c.rbac, 'cluster-admin')
    await ensureCluster(c.rbac, 'view')
    return { ok: true, value: true }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/**
 * The binding of `role` in `namespace` for its group. `value` is false when
 * the namespace does not exist.
 */
export async function ensureNamespaceBinding(input: BuildKubeClientInput, namespace: string, role: NamespaceRole): Promise<OpResult<boolean>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  const name = namespaceBindingName(role)
  const group = namespaceGroup(namespace, role)
  const body: V1RoleBinding = { metadata: { name, namespace, labels: LABELS }, roleRef: roleRef(role), subjects: groupSubject(group) }
  try {
    const value = await ensure(
      () => c.rbac.readNamespacedRoleBinding({ name, namespace }),
      () => c.rbac.createNamespacedRoleBinding({ namespace, body }),
      () => c.rbac.deleteNamespacedRoleBinding({ name, namespace }),
      role, group,
    )
    return { ok: true, value }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/** Every binding the relay wrote in the cluster, deleted (the relay turned off). */
export async function removeRelayBindings(input: BuildKubeClientInput): Promise<OpResult<number>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  const gone = (err: unknown) => { if (classifyK8sError(err) !== 'not_found') throw err }
  try {
    const [crbs, rbs] = await Promise.all([
      withDeadline(c.rbac.listClusterRoleBinding({ labelSelector: LABEL_SELECTOR })),
      withDeadline(c.rbac.listRoleBindingForAllNamespaces({ labelSelector: LABEL_SELECTOR })),
    ])
    let removed = 0
    for (const b of crbs.items ?? []) {
      await withDeadline(c.rbac.deleteClusterRoleBinding({ name: b.metadata!.name! })).catch(gone)
      removed++
    }
    for (const b of rbs.items ?? []) {
      await withDeadline(c.rbac.deleteNamespacedRoleBinding({ name: b.metadata!.name!, namespace: b.metadata!.namespace! })).catch(gone)
      removed++
    }
    return { ok: true, value: removed }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/**
 * Whether ProxCenter's credential may impersonate users and groups: without
 * that right, every call of the relay would be refused by the cluster.
 */
export async function canImpersonate(input: BuildKubeClientInput): Promise<OpResult<boolean>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    const ask = async (resource: string) => {
      const r = await withDeadline(c.authz.createSelfSubjectAccessReview({
        body: { apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview', spec: { resourceAttributes: { verb: 'impersonate', group: '', resource } } },
      }))
      return r.status?.allowed === true
    }
    const [users, groups] = await Promise.all([ask('users'), ask('groups')])
    return { ok: true, value: users && groups }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}
