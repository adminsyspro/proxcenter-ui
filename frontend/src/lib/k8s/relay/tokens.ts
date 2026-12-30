// The tokens of the kubectl relay: `pxck_` and 32 random bytes, one per user
// and cluster, kept as an HMAC only. They are good on /k8s-relay/ alone (an
// API token `pxc_` is refused there, and a `pxck_` everywhere else). Taking
// one back also ends the calls it has open in the orchestrator.

import { createHmac, randomBytes } from 'node:crypto'
import { pepper } from '@/lib/crypto/keyring/state'
import { prisma } from '@/lib/db/prisma'
import { ORCHESTRATOR_URL } from '@/lib/orchestrator/url'
import { orchestratorServiceHeaders } from '@/lib/orchestrator/headers'

export const RELAY_TOKEN_PREFIX = 'pxck_'
const PREFIX_RANDOM_CHARS = 8
/** A token's random part is 43 characters: anything far off is not one. */
const MAX_TOKEN_LENGTH = 128
const REVOKE_BATCH = 1000
const REVOKE_TIMEOUT_MS = 5000

export interface GeneratedRelayToken { secret: string; prefix: string; hash: string }

export function hashRelayToken(secret: string): string {
  // The stored pepper never rotates (roadmap#311); APP_SECRET until one is stored.
  const key = pepper()
  if (!key) throw new Error('APP_SECRET is required to hash relay tokens')
  // Its own domain: a relay token's hash never matches an API token's.
  return createHmac('sha256', key).update(`k8s-relay-token:${secret}`, 'utf8').digest('hex')
}

/** Whether a string has the shape of a relay token (checked before any lookup). */
export const looksLikeRelayToken = (s: string) =>
  s.startsWith(RELAY_TOKEN_PREFIX) && s.length > RELAY_TOKEN_PREFIX.length + PREFIX_RANDOM_CHARS && s.length <= MAX_TOKEN_LENGTH && /^[A-Za-z0-9_-]+$/.test(s)

export function generateRelayToken(): GeneratedRelayToken {
  const secret = `${RELAY_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
  return { secret, prefix: secret.slice(0, RELAY_TOKEN_PREFIX.length + PREFIX_RANDOM_CHARS), hash: hashRelayToken(secret) }
}

/**
 * Asks the orchestrator to end the calls the tokens have open (a watch, an
 * exec, a port-forward). Best effort: a token taken back is refused at its
 * next call anyway. Returns how many calls were ended, or null when the
 * orchestrator could not be told.
 */
export async function endRelayCalls(tokenIds: string[]): Promise<number | null> {
  if (tokenIds.length === 0) return 0
  let closed = 0
  try {
    for (let i = 0; i < tokenIds.length; i += REVOKE_BATCH) {
      const res = await fetch(`${ORCHESTRATOR_URL}/api/v1/k8s/relay/revoke`, {
        method: 'POST',
        headers: orchestratorServiceHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ tokenIds: tokenIds.slice(i, i + REVOKE_BATCH) }),
        signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
        cache: 'no-store',
      })
      if (!res.ok) return null
      const body = (await res.json().catch(() => null)) as { closed?: unknown } | null
      closed += typeof body?.closed === 'number' ? body.closed : 0
    }
    return closed
  } catch {
    return null
  }
}

/** The tokens still good, among `where`. */
const liveWhere = (where: Record<string, unknown>) => ({ ...where, revokedAt: null, expiresAt: { gt: new Date() } })

/**
 * Takes back every live token matching `where` and ends their open calls.
 * `by` names the person who did it, for the sessions view. Returns how many
 * tokens were taken back.
 */
export async function revokeRelayTokens(
  where: Record<string, unknown>, reason: string, by: string | null = null,
): Promise<{ revoked: number; callsEnded: number | null }> {
  const rows = await prisma.kubernetesRelayToken.findMany({ where: liveWhere(where), select: { id: true } })
  if (rows.length === 0) return { revoked: 0, callsEnded: 0 }
  const ids = rows.map(r => r.id)
  await prisma.kubernetesRelayToken.updateMany({
    where: { id: { in: ids }, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason.slice(0, 200), revokedBy: by ? by.slice(0, 320) : null },
  })
  return { revoked: ids.length, callsEnded: await endRelayCalls(ids) }
}

/**
 * Hands a user a new token for a cluster, good for `ttlHours`. Every token
 * it held before is taken back: one token per user and cluster. Two tokens
 * asked at once: the later one stays.
 */
export async function issueRelayToken(
  input: { tenantId: string; clusterId: string; userId: string; userEmail: string; ttlHours: number },
): Promise<{ id: string; secret: string; prefix: string; expiresAt: Date }> {
  const token = generateRelayToken()
  const expiresAt = new Date(Date.now() + input.ttlHours * 3600_000)
  const row = await prisma.kubernetesRelayToken.create({
    data: {
      tenantId: input.tenantId, clusterId: input.clusterId, userId: input.userId, userEmail: input.userEmail,
      tokenHash: token.hash, prefix: token.prefix, expiresAt,
    },
    select: { id: true, issuedAt: true },
  })
  await revokeRelayTokens(
    { clusterId: input.clusterId, userId: input.userId, id: { not: row.id }, issuedAt: { lte: row.issuedAt } },
    'replaced by a new token',
  )
  return { id: row.id, secret: token.secret, prefix: token.prefix, expiresAt }
}

export interface RelayTokenRecord {
  id: string
  userId: string
  userEmail: string
  prefix: string
  issuedAt: string
  expiresAt: string
  lastUsedAt: string | null
  lastIp: string | null
}

type TokenRow = { id: string; userId: string; userEmail: string; prefix: string; issuedAt: Date; expiresAt: Date; lastUsedAt: Date | null; lastIp: string | null }

const toRecord = (r: TokenRow): RelayTokenRecord => ({
  id: r.id, userId: r.userId, userEmail: r.userEmail, prefix: r.prefix, issuedAt: r.issuedAt.toISOString(), expiresAt: r.expiresAt.toISOString(),
  lastUsedAt: r.lastUsedAt?.toISOString() ?? null, lastIp: r.lastIp,
})

const RECORD_SELECT = { id: true, userId: true, userEmail: true, prefix: true, issuedAt: true, expiresAt: true, lastUsedAt: true, lastIp: true } as const

/** A user's live token for a cluster, or null. */
export async function getRelayToken(clusterId: string, userId: string): Promise<RelayTokenRecord | null> {
  const row = await prisma.kubernetesRelayToken.findFirst({ where: liveWhere({ clusterId, userId }), select: RECORD_SELECT, orderBy: { issuedAt: 'desc' } })
  return row ? toRecord(row) : null
}

/** The live tokens of a cluster, for its administrators. */
export async function listRelayTokens(clusterId: string): Promise<RelayTokenRecord[]> {
  const rows = await prisma.kubernetesRelayToken.findMany({ where: liveWhere({ clusterId }), select: RECORD_SELECT, orderBy: { issuedAt: 'desc' } })
  return rows.map(toRecord)
}
