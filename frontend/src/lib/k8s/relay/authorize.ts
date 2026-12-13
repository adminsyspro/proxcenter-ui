// Who a kubectl call through the relay acts as. start.js (k8s-relay.js)
// asks here, through /api/internal/k8s-relay/authorize, for each new token
// and keeps the answer 30 seconds: the token, its account and the cluster
// are checked, the user's rights are read again (the same plan as the
// personal accesses: what ProxCenter gives it, under the ceiling an
// administrator put), the bindings their groups need are made sure of, and
// the identity the orchestrator trusts is signed.

import { prisma } from '@/lib/db/prisma'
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

export type AuthorizeResult =
  | { ok: true; identity: string; cacheMs: number }
  | { ok: false; status: 401 | 403 | 502; reason: 'Unauthorized' | 'Forbidden' | 'BadGateway'; message: string }

const unauthorized = (): AuthorizeResult => ({ ok: false, status: 401, reason: 'Unauthorized', message: 'the ProxCenter kubectl token is not valid (expired, revoked or for another cluster)' })
const forbidden = (message: string): AuthorizeResult => ({ ok: false, status: 403, reason: 'Forbidden', message })

export async function authorizeRelayCall(input: { token: string; clusterId: string; clientIp: string }): Promise<AuthorizeResult> {
  const appSecret = process.env.APP_SECRET || ''
  if (!appSecret || !looksLikeRelayToken(input.token)) return unauthorized()
  const row = await prisma.kubernetesRelayToken.findUnique({
    where: { tokenHash: hashRelayToken(input.token) },
    select: {
      id: true, tenantId: true, clusterId: true, userId: true, expiresAt: true, revokedAt: true, lastUsedAt: true, lastIp: true,
      user: { select: { email: true, enabled: true, serviceAccount: true, totpEnabled: true } },
    },
  })
  const now = Date.now()
  if (!row || row.clusterId !== input.clusterId || row.revokedAt || row.expiresAt.getTime() <= now) return unauthorized()
  // The account may no longer hold an access: disabled, turned into a service account, second factor removed.
  if (!row.user.enabled || row.user.serviceAccount || !row.user.totpEnabled) return unauthorized()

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

  const ip = input.clientIp.slice(0, MAX_IP_LENGTH)
  if (!row.lastUsedAt || now - row.lastUsedAt.getTime() >= LAST_USED_EVERY_MS || row.lastIp !== ip) {
    await prisma.kubernetesRelayToken.updateMany({ where: { id: row.id }, data: { lastUsedAt: new Date(now), lastIp: ip } }).catch(() => {})
  }

  const exp = Math.floor(now / 1000) + IDENTITY_LIFETIME_SECONDS
  const identity = signIdentity(deriveIdentityKey(appSecret), {
    tid: row.id, uid: row.userId, email: row.user.email, ten: row.tenantId, cid: input.clusterId, user, groups, ip, exp,
  })
  // Never reused past the token's own end, nor near the identity's.
  const cacheMs = Math.max(0, Math.min(AUTHORIZE_CACHE_MS, row.expiresAt.getTime() - now, (IDENTITY_LIFETIME_SECONDS - 30) * 1000))
  return { ok: true, identity, cacheMs }
}
