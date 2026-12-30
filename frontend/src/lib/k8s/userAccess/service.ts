// Personal kubectl accesses: handing one out, and keeping every one of them
// in step with ProxCenter. An access never outlives the rights it was given
// for: whenever a user's rights, a project, a role or the platform change, the
// accesses concerned are written again or taken out of their cluster
// (lib/k8s/userAccess/hooks.ts calls in here). What the cluster could not be
// told stays recorded (`sync_pending`, `revoke_pending`) and is tried again
// at every later pass; the token expires on its own in the meantime.

import { prisma } from '@/lib/db/prisma'
import { PERMISSIONS, kubernetesNamespaceScope } from '@/lib/rbac'
import { userHasAccessToTenant } from '@/lib/tenant'
import { audit } from '@/lib/audit'
import { getClusterWithCredential } from '../repository'
import { credToInput } from '../orchestrator'
import { isPodAccessEnabled } from '../podAccess/settings'
import { buildKubeconfigYaml } from '../server/client'
import { applyGrants, enforceUserAccess, issueAccess, removeAccess, type EnforceReport } from '../server/userAccessOps'
import { grantsEmpty, grantsEqual, limitGrants, planGrants, readGrants, serviceAccountName, validLimit, type AccessGrants, type AccessLimit } from './plan'

export type AccessState = 'active' | 'sync_pending' | 'revoke_pending'

export interface AccessRecord {
  userId: string
  userEmail: string
  grants: AccessGrants
  state: AccessState
  lastError: string | null
  issuedAt: string
  expiresAt: string
}

type Row = {
  id: string; tenantId: string; clusterId: string; userId: string; userEmail: string; serviceAccount: string
  grants: unknown; state: string; lastError: string | null; issuedAt: Date; expiresAt: Date
}

const toRecord = (r: Row): AccessRecord => ({
  userId: r.userId,
  userEmail: r.userEmail,
  grants: readGrants(r.grants),
  state: (r.state === 'sync_pending' || r.state === 'revoke_pending' ? r.state : 'active') as AccessState,
  lastError: r.lastError,
  issuedAt: r.issuedAt.toISOString(),
  expiresAt: r.expiresAt.toISOString(),
})

/**
 * Whether the account may hold an access at all: enabled, a person, with a
 * second factor, in a tenant that is not suspended and still its own.
 */
async function eligible(userId: string, tenantId: string): Promise<boolean> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { enabled: true, serviceAccount: true, totpEnabled: true } })
  if (!u || !u.enabled || u.serviceAccount || !u.totpEnabled) return false
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { enabled: true } })
  return !!tenant?.enabled && await userHasAccessToTenant(userId, tenantId)
}

/** The ceiling an administrator put on a user's access to a cluster, or null. */
export async function getLimit(clusterId: string, userId: string): Promise<AccessLimit | null> {
  const row = await prisma.kubernetesUserAccessLimit.findUnique({ where: { clusterId_userId: { clusterId, userId } }, select: { limit: true } })
  // A value it does not know reads as the strictest one.
  return row ? (validLimit(row.limit) ? row.limit : 'none') : null
}

/** What a user's ProxCenter rights give it in a cluster, now, without the ceiling. */
export async function rightsGrants(userId: string, tenantId: string, clusterId: string): Promise<AccessGrants> {
  const scope = (permission: string) => kubernetesNamespaceScope(userId, permission, clusterId, tenantId)
  const [view, manage, exec, owner, podAccess] = await Promise.all([
    scope(PERMISSIONS.K8S_VIEW), scope(PERMISSIONS.K8S_MANAGE), scope(PERMISSIONS.K8S_EXEC), scope(PERMISSIONS.K8S_NAMESPACES), isPodAccessEnabled(),
  ])
  return planGrants({ view, manage, exec, owner, podAccess })
}

/** What a user's personal access to a cluster may hold, now: its rights, under the ceiling an administrator put. */
export async function userGrants(userId: string, tenantId: string, clusterId: string): Promise<AccessGrants> {
  const [grants, limit] = await Promise.all([rightsGrants(userId, tenantId, clusterId), getLimit(clusterId, userId)])
  return limitGrants(grants, limit)
}

type ClusterFound = NonNullable<Awaited<ReturnType<typeof getClusterWithCredential>>>
const inputOf = (c: ClusterFound) => credToInput({ clusterId: c.row.id, credentialVersion: c.row.credentialVersion, cred: c.credential })

export type IssueResult =
  | { ok: true; kubeconfig: string; expiresAt: string; grants: AccessGrants }
  | { ok: false; error: 'disabled' | 'no_rights' | 'limited' | 'not_eligible' | 'forbidden' | 'unreachable' }

/**
 * Hands a user a kubeconfig of its own for a cluster: a fresh ServiceAccount
 * (the one before, and its token, are gone), bound to what its rights give
 * now, and a token for the lifetime the cluster's administrator set. The
 * kubeconfig is returned once and kept nowhere.
 */
export async function issueUserAccess(tenantId: string, cluster: ClusterFound, user: { id: string; email: string }): Promise<IssueResult> {
  if (!cluster.row.userAccessEnabled) return { ok: false, error: 'disabled' }
  if (!(await eligible(user.id, tenantId))) return { ok: false, error: 'not_eligible' }
  if ((await getLimit(cluster.row.id, user.id)) === 'none') return { ok: false, error: 'limited' }
  const grants = await userGrants(user.id, tenantId, cluster.row.id)
  if (grantsEmpty(grants)) return { ok: false, error: 'no_rights' }
  const serviceAccount = serviceAccountName(user.id)
  const where = { clusterId_userId: { clusterId: cluster.row.id, userId: user.id } }
  const r = await issueAccess(inputOf(cluster), serviceAccount, user.email, grants, cluster.row.userAccessTtlHours * 3600)
  if (!r.ok || !r.value) {
    // The access before this one may be half removed: it is taken out for good at the next pass.
    await prisma.kubernetesUserAccess.updateMany({ where: { clusterId: cluster.row.id, userId: user.id }, data: { state: 'revoke_pending', lastError: r.errorCode ?? 'unreachable' } })
    return { ok: false, error: r.errorCode === 'forbidden' ? 'forbidden' : 'unreachable' }
  }
  const data = { tenantId, userEmail: user.email, serviceAccount, grants: grants as object, state: 'active', lastError: null, issuedAt: new Date(), expiresAt: r.value.expiresAt }
  await prisma.kubernetesUserAccess.upsert({ where, create: { clusterId: cluster.row.id, userId: user.id, ...data }, update: data })
  const kubeconfig = buildKubeconfigYaml({ ...cluster.credential, credentialType: 'token', credential: r.value.token, contextName: cluster.row.name })
  return { ok: true, kubeconfig, expiresAt: r.value.expiresAt.toISOString(), grants }
}

async function auditChange(row: Row, clusterName: string, action: 'update' | 'delete', status: 'success' | 'failure', details: Record<string, unknown>) {
  await audit({
    action, category: 'k8s', resourceType: 'kubernetesUserAccess', resourceId: `${row.clusterId}/${row.userId}`, resourceName: row.userEmail,
    status, tenantId: row.tenantId, details: { cluster: clusterName, ...details },
  }).catch(() => {})
}

/**
 * Puts one access back in step: taken out of its cluster when it expired, was
 * revoked, the cluster no longer offers personal accesses, the account may no
 * longer hold one or its rights give nothing; its bindings written again when
 * its rights changed. True when the cluster now says what ProxCenter says.
 */
async function syncRow(row: Row, reason: string): Promise<boolean> {
  const cluster = await getClusterWithCredential(row.tenantId, row.clusterId)
  if (!cluster) {
    await prisma.kubernetesUserAccess.deleteMany({ where: { id: row.id } })
    return true
  }
  const input = inputOf(cluster)
  const mustGo = row.state === 'revoke_pending' || row.expiresAt.getTime() <= Date.now() || !cluster.row.userAccessEnabled || !(await eligible(row.userId, row.tenantId))
  const wanted = mustGo ? null : await userGrants(row.userId, row.tenantId, row.clusterId)
  if (!wanted || grantsEmpty(wanted)) {
    const r = await removeAccess(input, row.serviceAccount)
    if (r.ok) {
      await prisma.kubernetesUserAccess.deleteMany({ where: { id: row.id } })
      await auditChange(row, cluster.row.name, 'delete', 'success', { reason })
      return true
    }
    await prisma.kubernetesUserAccess.updateMany({ where: { id: row.id }, data: { state: 'revoke_pending', lastError: r.errorCode ?? 'unreachable' } })
    await auditChange(row, cluster.row.name, 'delete', 'failure', { reason, error: r.errorCode })
    return false
  }
  if (row.state === 'active' && grantsEqual(wanted, readGrants(row.grants))) return true
  const r = await applyGrants(input, row.serviceAccount, wanted)
  if (r.ok) {
    await prisma.kubernetesUserAccess.updateMany({ where: { id: row.id }, data: { grants: wanted as object, state: 'active', lastError: null } })
    await auditChange(row, cluster.row.name, 'update', 'success', { reason, grants: wanted })
    return true
  }
  await prisma.kubernetesUserAccess.updateMany({ where: { id: row.id }, data: { state: 'sync_pending', lastError: r.errorCode ?? 'unreachable' } })
  await auditChange(row, cluster.row.name, 'update', 'failure', { reason, error: r.errorCode })
  return false
}

export interface SyncSummary { checked: number; failed: number }

/** Every access matching `where`, put back in step, one cluster call at a time per access. */
async function syncWhere(where: Record<string, unknown>, reason: string, opts: { revoke?: boolean } = {}): Promise<SyncSummary> {
  // The common case, read first: nobody holds an access, nothing to do.
  const rows = (await prisma.kubernetesUserAccess.findMany({ where })) as Row[]
  if (rows.length === 0) return { checked: 0, failed: 0 }
  if (opts.revoke) await prisma.kubernetesUserAccess.updateMany({ where, data: { state: 'revoke_pending' } })
  const results = await Promise.all(rows.map(row => syncRow(opts.revoke ? { ...row, state: 'revoke_pending' } : row, reason).catch(() => false)))
  return { checked: rows.length, failed: results.filter(ok => !ok).length }
}

/** A user's rights changed: its accesses follow, on every cluster. */
export const syncUser = (userId: string, reason: string) => syncWhere({ userId }, reason)
/** A project or a namespace of a cluster changed: the accesses of that cluster follow. */
export const syncCluster = (clusterId: string, reason: string) => syncWhere({ clusterId }, reason)
/** The tenant was suspended or deleted: its accesses are taken out. */
export const syncTenant = (tenantId: string, reason: string) => syncWhere({ tenantId }, reason)
/** A platform setting changed: every access follows. */
export const syncEvery = (reason: string) => syncWhere({}, reason)
/** A user may no longer hold any access (disabled, deleted, sessions revoked, second factor removed). */
export const revokeUser = (userId: string, reason: string) => syncWhere({ userId }, reason, { revoke: true })
/** One access taken back, by its user or by an administrator of the cluster. */
export const revokeOne = (clusterId: string, userId: string, reason: string) => syncWhere({ clusterId, userId }, reason, { revoke: true })
/** Every access of a cluster taken back: personal accesses turned off, or the cluster leaving ProxCenter. */
export const revokeCluster = (clusterId: string, reason: string) => syncWhere({ clusterId }, reason, { revoke: true })
/** Everybody out (the "revoke every session" of the administration). */
export const revokeEvery = (reason: string) => syncWhere({}, reason, { revoke: true })

export interface LimitRecord { userId: string; userEmail: string; userName: string | null; limit: AccessLimit; setBy: string | null; updatedAt: string }

/** The ceilings put on the accesses of a cluster, for its administrators. */
export async function listLimits(clusterId: string): Promise<LimitRecord[]> {
  const rows = await prisma.kubernetesUserAccessLimit.findMany({
    where: { clusterId }, include: { user: { select: { email: true, name: true } } }, orderBy: { updatedAt: 'desc' },
  })
  return rows.map(r => ({
    userId: r.userId, userEmail: r.user.email, userName: r.user.name, limit: validLimit(r.limit) ? r.limit : 'none',
    setBy: r.setBy, updatedAt: r.updatedAt.toISOString(),
  }))
}

/**
 * Puts a ceiling on one user's access to a cluster, or takes it off (null),
 * then puts the access it holds, if any, in step at once: its bindings
 * written again under the ceiling, or the access taken out with `none`.
 */
export async function setLimit(tenantId: string, clusterId: string, userId: string, limit: AccessLimit | null, setBy: string): Promise<{ before: AccessLimit | null; sync: SyncSummary }> {
  const before = await getLimit(clusterId, userId)
  const where = { clusterId_userId: { clusterId, userId } }
  if (limit) await prisma.kubernetesUserAccessLimit.upsert({ where, create: { tenantId, clusterId, userId, limit, setBy }, update: { limit, setBy } })
  else await prisma.kubernetesUserAccessLimit.deleteMany({ where: { clusterId, userId } })
  const sync = limit === 'none'
    ? await revokeOne(clusterId, userId, 'kubectl access turned off by an administrator')
    : await syncWhere({ clusterId, userId }, 'kubectl ceiling changed')
  return { before, sync }
}

/** A user's access to a cluster, or null. */
export async function getAccess(clusterId: string, userId: string): Promise<AccessRecord | null> {
  const row = await prisma.kubernetesUserAccess.findUnique({ where: { clusterId_userId: { clusterId, userId } } })
  return row ? toRecord(row as Row) : null
}

/**
 * The accesses of a cluster, for its administrators. What was left pending or
 * has expired is tried again first, so the list says what the cluster holds.
 */
export async function listAccesses(clusterId: string): Promise<AccessRecord[]> {
  await syncWhere({ clusterId, OR: [{ state: { not: 'active' } }, { expiresAt: { lte: new Date() } }] }, 'cleanup')
  const rows = await prisma.kubernetesUserAccess.findMany({ where: { clusterId }, orderBy: { issuedAt: 'desc' } })
  return (rows as Row[]).map(toRecord)
}

const changed = (r: EnforceReport) =>
  r.restored.length + r.foreignRemoved.length + r.tokenSecretsRemoved.length + r.orphansRemoved.length > 0

/**
 * Makes one cluster hold exactly what ProxCenter says for its personal
 * accesses, whatever was changed there by hand (see enforceUserAccess). An
 * access whose account is gone from the cluster is forgotten (its token died
 * with it). Every correction is audited. True when the cluster answered.
 */
export async function enforceCluster(clusterId: string): Promise<boolean> {
  const meta = await prisma.kubernetesCluster.findUnique({ where: { id: clusterId }, select: { tenantId: true } })
  if (!meta) return true
  const cluster = await getClusterWithCredential(meta.tenantId, clusterId)
  if (!cluster) return true
  const rows = (await prisma.kubernetesUserAccess.findMany({ where: { clusterId } })) as Row[]
  const now = Date.now()
  const expected: Record<string, AccessGrants> = {}
  for (const row of rows) {
    // Revoked or expired: its account must not stay. Pending a change: what the rights say now, never the old grants.
    if (row.state === 'revoke_pending' || row.expiresAt.getTime() <= now) continue
    expected[row.serviceAccount] = row.state === 'sync_pending' ? await userGrants(row.userId, row.tenantId, clusterId) : readGrants(row.grants)
  }
  const r = await enforceUserAccess(inputOf(cluster), expected)
  if (!r.ok || !r.value) return false
  const report = r.value
  const missing = rows.filter(row => report.missingAccounts.includes(row.serviceAccount))
  for (const row of missing) {
    await prisma.kubernetesUserAccess.deleteMany({ where: { id: row.id } })
    await auditChange(row, cluster.row.name, 'delete', 'success', { reason: 'account removed in the cluster' })
  }
  if (changed(report)) {
    console.warn(`[k8s-user-access] cluster ${cluster.row.name}: RBAC changed by hand, put back (${report.restored.length} binding(s), ${report.foreignRemoved.length} foreign, ${report.tokenSecretsRemoved.length} token secret(s), ${report.orphansRemoved.length} orphan account(s))`)
    await audit({
      action: 'update', category: 'k8s', resourceType: 'kubernetesUserAccessDrift', resourceId: clusterId, resourceName: cluster.row.name,
      status: 'failure', errorMessage: 'RBAC of the personal kubectl accesses changed outside ProxCenter, put back',
      tenantId: meta.tenantId, details: { ...report, missingAccounts: undefined },
    }).catch(() => {})
  }
  return true
}

/**
 * Every cluster where an access is recorded or personal accesses are on.
 * A cluster that never had one costs one call (its namespace does not exist).
 */
export async function enforceEvery(): Promise<SyncSummary> {
  const [withRows, enabled] = await Promise.all([
    prisma.kubernetesUserAccess.findMany({ distinct: ['clusterId'], select: { clusterId: true } }),
    prisma.kubernetesCluster.findMany({ where: { userAccessEnabled: true }, select: { id: true } }),
  ])
  const ids = [...new Set([...withRows.map(r => r.clusterId), ...enabled.map(c => c.id)])]
  const results = await Promise.all(ids.map(id => enforceCluster(id).catch(() => false)))
  return { checked: ids.length, failed: results.filter(ok => !ok).length }
}
