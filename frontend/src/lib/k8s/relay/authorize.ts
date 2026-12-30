// Who a kubectl call through the relay acts as. start.js (k8s-relay.mts)
// asks here, through /api/internal/k8s-relay/authorize, for each new token
// and keeps the answer 30 seconds: the token, its account and the cluster
// are checked, the user's rights are read again (the same plan as the
// personal accesses: what ProxCenter gives it, under the ceiling an
// administrator put), the bindings their groups need are made sure of, and
// the identity the orchestrator trusts is signed.

import { audit } from '@/lib/audit'
import { pepper } from '@/lib/crypto/keyring/state'
import { prisma } from '@/lib/db/prisma'
import { userHasAccessToTenant } from '@/lib/tenant'
import { grantsEmpty } from '../userAccess/plan'
import { ensureBindings } from './bindingCache'
import { userGrants } from '../userAccess/service'
import { deriveIdentityKey, IDENTITY_LIFETIME_SECONDS, MAX_GROUPS, relayGroups, relayUserName, signIdentity, validRelayName } from './identity'
import { hashRelayToken, looksLikeRelayToken } from './tokens'

export { _resetBindingCache, forgetClusterBindings } from './bindingCache'

/** How long start.js may reuse an answer. */
export const AUTHORIZE_CACHE_MS = 30_000
/** last_used_at is written at most this often per token. */
const LAST_USED_EVERY_MS = 60_000
const MAX_IP_LENGTH = 64
/** A refused token is written to the audit log at most this often. */
const REFUSAL_AUDIT_EVERY_MS = 10 * 60_000
const MAX_REFUSALS_KEPT = 10_000
const refusalsAudited = new Map<string, number>()

export function _resetRefusalAudit() { refusalsAudited.clear() }

/**
 * A token ProxCenter knows but no longer accepts (expired, revoked, another
 * cluster, an account that lost its access) is someone replaying it: one row
 * per token every ten minutes. A token ProxCenter does not know names no one
 * and is not written.
 */
function auditRefusal(row: { id: string; tenantId: string; userId: string; user: { email: string } }, clusterId: string, why: string, ip: string) {
  const now = Date.now()
  const last = refusalsAudited.get(row.id)
  if (last !== undefined && now - last < REFUSAL_AUDIT_EVERY_MS) return
  if (refusalsAudited.size >= MAX_REFUSALS_KEPT) refusalsAudited.clear()
  refusalsAudited.set(row.id, now)
  void audit({
    action: 'kubectl.refused', category: 'k8s', resourceType: 'k8s_cluster', resourceId: clusterId,
    status: 'failure', details: { tokenId: row.id, reason: why },
    userId: row.userId, userEmail: row.user.email, tenantId: row.tenantId, ipAddress: ip,
  }).catch(() => {})
}

export type AuthorizeResult =
  | { ok: true; identity: string; cacheMs: number }
  | { ok: false; status: 401 | 403 | 502; reason: 'Unauthorized' | 'Forbidden' | 'BadGateway'; message: string }

const unauthorized = (): AuthorizeResult => ({ ok: false, status: 401, reason: 'Unauthorized', message: 'the ProxCenter kubectl token is not valid (expired, revoked or for another cluster)' })
const forbidden = (message: string): AuthorizeResult => ({ ok: false, status: 403, reason: 'Forbidden', message })

export async function authorizeRelayCall(input: { token: string; clusterId: string; clientIp: string }): Promise<AuthorizeResult> {
  // The identity key comes from the stored pepper, which never rotates
  // (roadmap#311), else APP_SECRET; the orchestrator derives the same.
  const identitySecret = pepper()
  if (!identitySecret || !looksLikeRelayToken(input.token)) return unauthorized()
  const row = await prisma.kubernetesRelayToken.findUnique({
    where: { tokenHash: hashRelayToken(input.token) },
    select: {
      id: true, tenantId: true, clusterId: true, userId: true, expiresAt: true, revokedAt: true, lastUsedAt: true, lastIp: true,
      user: { select: { email: true, enabled: true, serviceAccount: true, totpEnabled: true } },
    },
  })
  const now = Date.now()
  if (!row) return unauthorized()
  const ip = input.clientIp.slice(0, MAX_IP_LENGTH)
  const refused = (why: string) => { auditRefusal(row, input.clusterId, why, ip); return unauthorized() }
  if (row.clusterId !== input.clusterId) return refused('another_cluster')
  if (row.revokedAt) return refused('revoked')
  if (row.expiresAt.getTime() <= now) return refused('expired')
  // The account may no longer hold an access: disabled, turned into a service account, second factor removed.
  if (!row.user.enabled || row.user.serviceAccount || !row.user.totpEnabled) return refused('account')

  // The rules of a session: the tenant is enabled and the user still one of its members (or a super admin).
  const tenant = await prisma.tenant.findUnique({ where: { id: row.tenantId }, select: { enabled: true } })
  if (!tenant?.enabled) return refused('tenant_disabled')
  if (!(await userHasAccessToTenant(row.userId, row.tenantId))) return refused('not_a_member')

  const cluster = await prisma.kubernetesCluster.findUnique({ where: { id: input.clusterId }, select: { tenantId: true, relayEnabled: true } })
  if (!cluster || cluster.tenantId !== row.tenantId) return unauthorized()
  if (!cluster.relayEnabled) return forbidden('the kubectl relay is turned off for this cluster in ProxCenter')

  const grants = await userGrants(row.userId, row.tenantId, input.clusterId)
  if (grantsEmpty(grants)) return forbidden('your ProxCenter rights give no access to this cluster')
  const groups = relayGroups(grants)
  const user = relayUserName(row.userId, row.user.email)
  if (groups.length > MAX_GROUPS) return forbidden('your ProxCenter rights cover too many namespaces for the kubectl relay')
  if (!groups.every(validRelayName)) return forbidden('a namespace of your ProxCenter rights cannot be carried by the kubectl relay')

  if (!(await ensureBindings(row.tenantId, input.clusterId, grants))) {
    return { ok: false, status: 502, reason: 'BadGateway', message: 'ProxCenter could not prepare your access in the cluster, try again' }
  }

  if (!row.lastUsedAt || now - row.lastUsedAt.getTime() >= LAST_USED_EVERY_MS || row.lastIp !== ip) {
    await prisma.kubernetesRelayToken.updateMany({ where: { id: row.id }, data: { lastUsedAt: new Date(now), lastIp: ip } }).catch(() => {})
  }

  const exp = Math.floor(now / 1000) + IDENTITY_LIFETIME_SECONDS
  const identity = signIdentity(deriveIdentityKey(identitySecret), {
    tid: row.id, uid: row.userId, email: row.user.email, ten: row.tenantId, cid: input.clusterId, user, groups, ip, exp,
  })
  // Never reused past the token's own end, nor near the identity's.
  const cacheMs = Math.max(0, Math.min(AUTHORIZE_CACHE_MS, row.expiresAt.getTime() - now, (IDENTITY_LIFETIME_SECONDS - 30) * 1000))
  return { ok: true, identity, cacheMs }
}
