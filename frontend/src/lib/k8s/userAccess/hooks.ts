// Where the rest of ProxCenter tells the personal kubectl accesses that
// something changed. Each call counts the accesses concerned first and stops
// there when there is none (the usual case: one small read, nothing loaded),
// never throws, and never fails the action that made it: what the cluster
// could not be told is recorded and tried again (see service.ts, sweeper.ts).

type Summary = { checked: number; failed: number }
const NONE: Summary = { checked: 0, failed: 0 }

async function run(where: Record<string, unknown>, fn: (s: typeof import('./service')) => Promise<Summary>): Promise<Summary> {
  try {
    const { prisma } = await import('@/lib/db/prisma')
    if ((await prisma.kubernetesUserAccess.count({ where })) === 0) return NONE
    return await fn(await import('./service'))
  } catch (e) {
    console.error('[k8s-user-access] sync failed:', e instanceof Error ? e.message : 'unknown error')
    return NONE
  }
}

/** A role assignment or a direct permission of the user was written, changed or deleted. */
export const userRightsChanged = (userId: string) => run({ userId }, s => s.syncUser(userId, 'rights changed'))
/** A project of the cluster changed: namespaces created, put in or taken out, project deleted. */
export const clusterProjectsChanged = (clusterId: string) => run({ clusterId }, s => s.syncCluster(clusterId, 'project changed'))
/** A role changed or was deleted: whoever holds it may have lost a right. */
export const rolesChanged = () => run({}, s => s.syncEvery('role changed'))
/** The pod terminal switch changed: write levels depend on it. */
export const platformChanged = () => run({}, s => s.syncEvery('platform setting changed'))
/** The account may no longer hold an access: disabled, deleted, password changed, sessions revoked, second factor removed. */
export const userLocked = (userId: string, reason: string) => run({ userId }, s => s.revokeUser(userId, reason))
/** Every session of the installation was revoked. */
export const everyoneOut = () => run({}, s => s.revokeEvery('every session revoked'))
/** The cluster leaves ProxCenter, or turned personal accesses off. */
export const clusterClosed = (clusterId: string, reason: string) => run({ clusterId }, s => s.revokeCluster(clusterId, reason))
