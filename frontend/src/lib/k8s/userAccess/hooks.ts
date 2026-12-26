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

/**
 * The kubectl relay's tokens follow the same events where an account or a
 * cluster is shut out (its rights, by contrast, are read again at each call).
 * Their open calls are ended too. Never throws.
 */
async function relay(where: Record<string, unknown>, reason: string): Promise<void> {
  try {
    const { revokeRelayTokens } = await import('../relay/tokens')
    await revokeRelayTokens(where, reason)
  } catch (e) {
    console.error('[k8s-relay] revocation failed:', e instanceof Error ? e.message : 'unknown error')
  }
}

/** A role assignment or a direct permission of the user was written, changed or deleted. */
export function userRightsChanged(userId: string): Promise<Summary> {
  globalThis.__proxcenterForgetK8sRelay?.()
  return run({ userId }, s => s.syncUser(userId, 'rights changed'))
}
/** A project of the cluster changed: namespaces created, put in or taken out, project deleted. */
export const clusterProjectsChanged = (clusterId: string) => run({ clusterId }, s => s.syncCluster(clusterId, 'project changed'))
/** A role changed or was deleted: whoever holds it may have lost a right. */
export const rolesChanged = () => run({}, s => s.syncEvery('role changed'))
/** The pod terminal switch changed: write levels depend on it. */
export const platformChanged = () => run({}, s => s.syncEvery('platform setting changed'))
/** The account may no longer hold an access: disabled, deleted, password changed, sessions revoked, second factor removed. */
export async function userLocked(userId: string, reason: string): Promise<Summary> {
  await relay({ userId }, reason)
  return run({ userId }, s => s.revokeUser(userId, reason))
}
/** The tenant was suspended or deleted: nobody keeps an access in its name. */
export const tenantClosed = (tenantId: string, reason: string) => run({ tenantId }, s => s.syncTenant(tenantId, reason))
/** Every session of the installation was revoked. */
export async function everyoneOut(): Promise<Summary> {
  await relay({}, 'every session revoked')
  return run({}, s => s.revokeEvery('every session revoked'))
}
/**
 * The cluster leaves ProxCenter: its relay tokens go before their rows do, so
 * their open calls can be ended. A cluster that keeps running also loses the
 * bindings the relay wrote there; what could not be deleted is returned, with
 * the command that does it. Never throws.
 */
export async function relayClusterRemoved(tenantId: string, clusterId: string, keepsRunning: boolean): Promise<{ items: string[]; clusterCommands: string[] } | null> {
  await relay({ clusterId }, 'cluster removed')
  if (!keepsRunning) return null
  const { removeBindingsOfLeavingCluster, RELAY_BINDINGS_LEFT } = await import('../relay/settings')
  try {
    return await removeBindingsOfLeavingCluster(tenantId, clusterId)
  } catch (e) {
    console.error('[k8s-relay] bindings of the removed cluster not deleted:', e instanceof Error ? e.message : 'unknown error')
    return RELAY_BINDINGS_LEFT
  }
}
/** The cluster leaves ProxCenter, or turned personal accesses off. */
export const clusterClosed = (clusterId: string, reason: string) => run({ clusterId }, s => s.revokeCluster(clusterId, reason))
