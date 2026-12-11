// A user's personal kubectl access in a cluster: a ServiceAccount of its own
// in ProxCenter's namespace, bindings to Kubernetes' built-in roles, and one
// token that expires. Same guarded client and per-call deadline as the other
// cluster operations.

import { CoreV1Api, RbacAuthorizationV1Api, type V1ClusterRoleBinding, type V1RoleBinding } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { MANAGED_BY, MANAGED_BY_LABEL } from './registryOps'
import { POD_SECURITY_LABEL, USER_ACCESS_NAMESPACE } from '../namespaces/spec'
import type { AccessGrants } from '../userAccess/plan'

/** Where the users' ServiceAccounts live: no pod ever runs there. */
export { USER_ACCESS_NAMESPACE }
/** On every binding of a user's access, with its ServiceAccount's name: how they are found again. */
export const USER_ACCESS_LABEL = 'proxcenter.io/user-access'
/** The user a ServiceAccount stands for, readable in the cluster. */
export const USER_ANNOTATION = 'proxcenter.io/user'

const PER_CALL_TIMEOUT_MS = 10_000
const RBAC_GROUP = 'rbac.authorization.k8s.io'
/** Kubernetes refuses a token shorter than this. */
export const MIN_TOKEN_SECONDS = 600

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

const isNotFound = (err: unknown) => classifyK8sError(err) === 'not_found'
const gone = (err: unknown) => { if (!isNotFound(err)) throw err }

function clients(input: BuildKubeClientInput): { core: CoreV1Api; rbac: RbacAuthorizationV1Api } | null {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return null
  return { core: built.makeApiClient(CoreV1Api), rbac: built.makeApiClient(RbacAuthorizationV1Api) }
}

export const bindingName = (serviceAccount: string) => `proxcenter:user-access:${serviceAccount}`
const labels = (serviceAccount: string) => ({ [MANAGED_BY_LABEL]: MANAGED_BY, [USER_ACCESS_LABEL]: serviceAccount })
const subjects = (serviceAccount: string) => [{ kind: 'ServiceAccount', name: serviceAccount, namespace: USER_ACCESS_NAMESPACE }]
const roleRef = (name: string) => ({ apiGroup: RBAC_GROUP, kind: 'ClusterRole', name })

/**
 * ProxCenter's namespace for the users' ServiceAccounts: held to the
 * restricted level, nothing runs in it. One that exists without ProxCenter's
 * mark was made by someone else, who may hold rights in it: refused (403).
 */
async function ensureNamespace(core: CoreV1Api): Promise<void> {
  try {
    const ns = await withDeadline(core.readNamespace({ name: USER_ACCESS_NAMESPACE }))
    if (ns.metadata?.labels?.[MANAGED_BY_LABEL] !== MANAGED_BY) throw Object.assign(new Error('namespace not managed by ProxCenter'), { code: 403 })
  } catch (err) {
    gone(err)
    await withDeadline(core.createNamespace({
      body: { metadata: { name: USER_ACCESS_NAMESPACE, labels: { [MANAGED_BY_LABEL]: MANAGED_BY, [POD_SECURITY_LABEL]: 'restricted' } } },
    }))
  }
}

/**
 * Takes the bindings of a ServiceAccount to exactly `grants`: the ones that
 * are not (or no longer) wanted go FIRST, so a right taken back is gone even
 * when a later call fails; a role changed is a binding replaced (its role is
 * immutable). A namespace that no longer exists is skipped.
 */
async function reconcile(rbac: RbacAuthorizationV1Api, serviceAccount: string, grants: AccessGrants): Promise<void> {
  const labelSelector = `${USER_ACCESS_LABEL}=${serviceAccount}`
  const [crbs, rbs] = await Promise.all([
    withDeadline(rbac.listClusterRoleBinding({ labelSelector })),
    withDeadline(rbac.listRoleBindingForAllNamespaces({ labelSelector })),
  ])
  let clusterKept = false
  for (const b of (crbs.items ?? []) as V1ClusterRoleBinding[]) {
    if (grants.cluster && b.roleRef?.name === grants.cluster && !clusterKept) { clusterKept = true; continue }
    await withDeadline(rbac.deleteClusterRoleBinding({ name: b.metadata!.name! })).catch(gone)
  }
  const kept = new Set<string>()
  for (const b of (rbs.items ?? []) as V1RoleBinding[]) {
    const ns = b.metadata?.namespace ?? ''
    if (grants.namespaces[ns] && b.roleRef?.name === grants.namespaces[ns] && !kept.has(ns)) { kept.add(ns); continue }
    await withDeadline(rbac.deleteNamespacedRoleBinding({ name: b.metadata!.name!, namespace: ns })).catch(gone)
  }
  const name = bindingName(serviceAccount)
  if (grants.cluster && !clusterKept) {
    await withDeadline(rbac.createClusterRoleBinding({
      body: { metadata: { name, labels: labels(serviceAccount) }, roleRef: roleRef(grants.cluster), subjects: subjects(serviceAccount) },
    }))
  }
  for (const [namespace, role] of Object.entries(grants.namespaces)) {
    if (kept.has(namespace)) continue
    await withDeadline(rbac.createNamespacedRoleBinding({
      namespace,
      body: { metadata: { name, namespace, labels: labels(serviceAccount) }, roleRef: roleRef(role), subjects: subjects(serviceAccount) },
    })).catch(gone)
  }
}

/** Writes the bindings of an existing access again, after the user's rights changed. */
export async function applyGrants(input: BuildKubeClientInput, serviceAccount: string, grants: AccessGrants): Promise<OpResult<{ applied: true }>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    await reconcile(c.rbac, serviceAccount, grants)
    return { ok: true, value: { applied: true } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/** Deletes every binding of a ServiceAccount, then the ServiceAccount: its token dies with it. */
async function remove(c: { core: CoreV1Api; rbac: RbacAuthorizationV1Api }, serviceAccount: string): Promise<void> {
  await withDeadline(c.core.deleteNamespacedServiceAccount({ name: serviceAccount, namespace: USER_ACCESS_NAMESPACE })).catch(gone)
  await reconcile(c.rbac, serviceAccount, { cluster: null, namespaces: {} })
}

/** Takes a user's access out of the cluster: its ServiceAccount (and so its token) and its bindings. */
export async function removeAccess(input: BuildKubeClientInput, serviceAccount: string): Promise<OpResult<{ removed: true }>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    await remove(c, serviceAccount)
    return { ok: true, value: { removed: true } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/**
 * Gives a user a fresh access: its ServiceAccount is deleted and created
 * again (a token issued before stops working: one token at a time), bound to
 * `grants`, and a token is asked for `ttlSeconds`. The bindings are written
 * before the ServiceAccount exists, so a failure half way leaves no identity
 * that works; a failure after it takes everything out again.
 */
export async function issueAccess(
  input: BuildKubeClientInput,
  serviceAccount: string,
  userEmail: string,
  grants: AccessGrants,
  ttlSeconds: number,
): Promise<OpResult<{ token: string; expiresAt: Date }>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    await ensureNamespace(c.core)
    await withDeadline(c.core.deleteNamespacedServiceAccount({ name: serviceAccount, namespace: USER_ACCESS_NAMESPACE })).catch(gone)
    await reconcile(c.rbac, serviceAccount, grants)
    await withDeadline(c.core.createNamespacedServiceAccount({
      namespace: USER_ACCESS_NAMESPACE,
      body: {
        metadata: { name: serviceAccount, namespace: USER_ACCESS_NAMESPACE, labels: labels(serviceAccount), annotations: { [USER_ANNOTATION]: userEmail } },
        automountServiceAccountToken: false,
      },
    }))
    const asked = Math.max(MIN_TOKEN_SECONDS, Math.floor(ttlSeconds))
    const tr = await withDeadline(c.core.createNamespacedServiceAccountToken({
      name: serviceAccount,
      namespace: USER_ACCESS_NAMESPACE,
      body: { apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest', spec: { expirationSeconds: asked, audiences: [] } },
    }))
    const token = tr.status?.token
    if (!token) throw new Error('the cluster returned no token')
    // The cluster may shorten the lifetime: what it says stands.
    const expiresAt = tr.status?.expirationTimestamp ? new Date(tr.status.expirationTimestamp) : new Date(Date.now() + asked * 1000)
    return { ok: true, value: { token, expiresAt } }
  } catch (err) {
    await remove(c, serviceAccount).catch(() => {})
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

// ---------------------------------------------------------------------------
// What the cluster really holds
// ---------------------------------------------------------------------------

const PAGE = 500
const SA_TOKEN_SECRET = 'kubernetes.io/service-account-token'
/** The group of every ServiceAccount of ProxCenter's namespace. */
export const USER_ACCESS_GROUP = `system:serviceaccounts:${USER_ACCESS_NAMESPACE}`

type Subject = { kind?: string; name?: string; namespace?: string; apiGroup?: string }
type Binding = { metadata?: { name?: string; namespace?: string; labels?: Record<string, string> }; roleRef?: { kind?: string; name?: string }; subjects?: Subject[] }

/**
 * Whether a subject is one of ProxCenter's accounts: as a ServiceAccount, as
 * the user name Kubernetes gives it (a `User` subject reaches it too), or all
 * of them through their group.
 */
const isOurs = (s: Subject) =>
  (s.kind === 'ServiceAccount' && s.namespace === USER_ACCESS_NAMESPACE) ||
  (s.kind === 'User' && !!s.name?.startsWith(`system:serviceaccount:${USER_ACCESS_NAMESPACE}:`)) ||
  (s.kind === 'Group' && s.name === USER_ACCESS_GROUP)

/** Every page of a list, never only the first one: a binding past the first page would go unseen. */
async function allPages<T>(list: (cont?: string) => Promise<{ items?: T[]; metadata?: { _continue?: string } }>): Promise<T[]> {
  const out: T[] = []
  let cont: string | undefined
  do {
    const page = await withDeadline(list(cont))
    out.push(...(page.items ?? []))
    cont = page.metadata?._continue || undefined
  } while (cont)
  return out
}

export interface EnforceReport {
  /** ProxCenter's bindings put back as they must be: "<namespace or cluster>/<role>" removed or added, per account. */
  restored: string[]
  /** Bindings someone else wrote that reached ProxCenter's accounts: "<namespace or cluster>/<name>". */
  foreignRemoved: string[]
  /** Token Secrets, which never expire, found on ProxCenter's accounts and deleted. */
  tokenSecretsRemoved: string[]
  /** Accounts found in the cluster that no access names, deleted. */
  orphansRemoved: string[]
  /** Accounts an access names but the cluster no longer has: their token is dead. */
  missingAccounts: string[]
}

const emptyReport = (): EnforceReport => ({ restored: [], foreignRemoved: [], tokenSecretsRemoved: [], orphansRemoved: [], missingAccounts: [] })

/** Whether a binding is exactly one ProxCenter writes for `serviceAccount` with `role`. */
function exact(b: Binding, serviceAccount: string, role: string): boolean {
  const s = b.subjects ?? []
  return b.metadata?.name === bindingName(serviceAccount) && b.roleRef?.kind === 'ClusterRole' && b.roleRef?.name === role &&
    s.length === 1 && s[0].kind === 'ServiceAccount' && s[0].name === serviceAccount && s[0].namespace === USER_ACCESS_NAMESPACE
}

/**
 * Makes the cluster hold exactly what ProxCenter says for the personal
 * kubectl accesses (`expected`: each ServiceAccount and its grants), whatever
 * was changed there by hand:
 * - ProxCenter's bindings: an extra one, a changed role or added subjects go,
 *   the missing ones are written again;
 * - a binding written by someone else that names one of the accounts, or all
 *   of them through their group, loses those subjects (deleted when nothing
 *   is left): nobody widens an access ProxCenter handed out;
 * - any binding inside ProxCenter's namespace goes (ProxCenter writes none,
 *   and one would let its subject act as the accounts), and so does any token
 *   Secret there (it would never expire);
 * - an account no access names is deleted.
 * Cluster-wide groups (system:serviceaccounts, system:authenticated) belong to
 * the cluster's own policy and are left alone. Nothing to do and nothing read
 * beyond one call when ProxCenter's namespace does not exist.
 */
export async function enforceUserAccess(input: BuildKubeClientInput, expected: Record<string, AccessGrants>): Promise<OpResult<EnforceReport>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  const report = emptyReport()
  try {
    let accounts: string[]
    try {
      const sas = await allPages(cont => c.core.listNamespacedServiceAccount({ namespace: USER_ACCESS_NAMESPACE, limit: PAGE, _continue: cont }))
      accounts = sas.map(sa => sa.metadata?.name ?? '').filter(n => n.startsWith('pxc-'))
    } catch (err) {
      if (!isNotFound(err)) throw err
      // No namespace: no account, nothing anyone could have widened.
      report.missingAccounts = Object.keys(expected)
      return { ok: true, value: report }
    }
    for (const sa of accounts) {
      if (expected[sa]) continue
      await withDeadline(c.core.deleteNamespacedServiceAccount({ name: sa, namespace: USER_ACCESS_NAMESPACE })).catch(gone)
      report.orphansRemoved.push(sa)
    }
    const present = new Set(accounts)
    report.missingAccounts = Object.keys(expected).filter(sa => !present.has(sa))

    const secrets = await allPages(cont => c.core.listNamespacedSecret({ namespace: USER_ACCESS_NAMESPACE, fieldSelector: `type=${SA_TOKEN_SECRET}`, limit: PAGE, _continue: cont }))
    for (const s of secrets) {
      const name = s.metadata?.name
      if (!name) continue
      await withDeadline(c.core.deleteNamespacedSecret({ name, namespace: USER_ACCESS_NAMESPACE })).catch(gone)
      report.tokenSecretsRemoved.push(name)
    }

    const [crbs, rbs] = await Promise.all([
      allPages<Binding>(cont => c.rbac.listClusterRoleBinding({ limit: PAGE, _continue: cont }) as Promise<{ items?: Binding[]; metadata?: { _continue?: string } }>),
      allPages<Binding>(cont => c.rbac.listRoleBindingForAllNamespaces({ limit: PAGE, _continue: cont }) as Promise<{ items?: Binding[]; metadata?: { _continue?: string } }>),
    ])
    const keptCluster = new Set<string>()
    const keptNamespaced = new Set<string>()
    const handle = async (b: Binding, scope: 'cluster' | 'namespace') => {
      const name = b.metadata?.name ?? ''
      const ns = b.metadata?.namespace ?? ''
      const where = scope === 'cluster' ? 'cluster' : ns
      const remove = () => (scope === 'cluster'
        ? withDeadline(c.rbac.deleteClusterRoleBinding({ name })).catch(gone)
        : withDeadline(c.rbac.deleteNamespacedRoleBinding({ name, namespace: ns })).catch(gone))
      const sa = b.metadata?.labels?.[USER_ACCESS_LABEL]
      if (sa && scope === 'namespace' && ns === USER_ACCESS_NAMESPACE) {
        await remove(); report.restored.push(`${sa}: ${where}/${b.roleRef?.name ?? '?'} removed`); return
      }
      if (sa) {
        const grants = expected[sa]
        const role = grants ? (scope === 'cluster' ? grants.cluster : grants.namespaces[ns]) : null
        const seen = scope === 'cluster' ? keptCluster : keptNamespaced
        const key = scope === 'cluster' ? sa : `${sa}|${ns}`
        if (role && present.has(sa) && exact(b, sa, role) && !seen.has(key)) { seen.add(key); return }
        await remove(); report.restored.push(`${sa}: ${where}/${b.roleRef?.name ?? '?'} removed`); return
      }
      // Someone else's binding. Inside ProxCenter's namespace, whoever it names: it goes.
      if (scope === 'namespace' && ns === USER_ACCESS_NAMESPACE) { await remove(); report.foreignRemoved.push(`${where}/${name}`); return }
      const subjects = b.subjects ?? []
      if (!subjects.some(isOurs)) return
      const rest = subjects.filter(s => !isOurs(s))
      if (rest.length === 0) await remove()
      else if (scope === 'cluster') await withDeadline(c.rbac.replaceClusterRoleBinding({ name, body: { ...(b as V1ClusterRoleBinding), subjects: rest } as V1ClusterRoleBinding }))
      else await withDeadline(c.rbac.replaceNamespacedRoleBinding({ name, namespace: ns, body: { ...(b as V1RoleBinding), subjects: rest } as V1RoleBinding }))
      report.foreignRemoved.push(`${where}/${name}`)
    }
    for (const b of crbs) await handle(b, 'cluster')
    for (const b of rbs) await handle(b, 'namespace')

    // What is missing is written again, for the accounts the cluster still has.
    for (const [sa, grants] of Object.entries(expected)) {
      if (!present.has(sa)) continue
      if (grants.cluster && !keptCluster.has(sa)) {
        await withDeadline(c.rbac.createClusterRoleBinding({
          body: { metadata: { name: bindingName(sa), labels: labels(sa) }, roleRef: roleRef(grants.cluster), subjects: subjects(sa) },
        }))
        report.restored.push(`${sa}: cluster/${grants.cluster} added`)
      }
      for (const [namespace, role] of Object.entries(grants.namespaces)) {
        if (keptNamespaced.has(`${sa}|${namespace}`)) continue
        const created = await withDeadline(c.rbac.createNamespacedRoleBinding({
          namespace,
          body: { metadata: { name: bindingName(sa), namespace, labels: labels(sa) }, roleRef: roleRef(role), subjects: subjects(sa) },
        })).then(() => true, (err) => { gone(err); return false })
        if (created) report.restored.push(`${sa}: ${namespace}/${role} added`)
      }
    }
    return { ok: true, value: report }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}
