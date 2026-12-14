// What a cluster's administrators read of its kubectl relay: the sessions
// (a session is one token: handed out, used, then expired or taken back) and
// the calls each one holds open right now on any orchestrator. The calls
// themselves are not kept: the orchestrators count them on the session.

import { prisma } from '@/lib/db/prisma'

/** An orchestrator refreshes its streams every 20 s: one silent longer than this went away. */
export const STREAM_STALE_MS = 90_000
export const PAGE_SIZE_MAX = 100

export type SessionState = 'active' | 'expired' | 'revoked'

export interface RelayStreamRecord {
  id: string
  kind: string
  resource: string
  namespace: string
  name: string
  clientIp: string
  startedAt: string
}

export interface RelaySession {
  id: string
  userId: string
  userEmail: string
  prefix: string
  state: SessionState
  issuedAt: string
  expiresAt: string
  revokedAt: string | null
  revokedBy: string | null
  revokedReason: string | null
  lastUsedAt: string | null
  lastIp: string | null
  /** The kubectl client of its last call (its User-Agent). */
  client: string | null
  calls: number
  lastCallAt: string | null
  streams: RelayStreamRecord[]
}

const clampPage = (page: number) => (Number.isInteger(page) && page >= 0 ? page : 0)
const clampSize = (size: number) => (Number.isInteger(size) && size > 0 ? Math.min(size, PAGE_SIZE_MAX) : 25)

function sessionWhere(clusterId: string, state: 'active' | 'past', now: Date) {
  return state === 'active'
    ? { clusterId, revokedAt: null, expiresAt: { gt: now } }
    : { clusterId, OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: now } }] }
}

/** One page of the sessions of a cluster, the live ones or the past ones, newest first. */
export async function listRelaySessions(
  clusterId: string, state: 'active' | 'past', page: number, pageSize: number, now = new Date(),
): Promise<{ total: number; sessions: RelaySession[] }> {
  const where = sessionWhere(clusterId, state, now)
  const size = clampSize(pageSize)
  const [total, tokens] = await Promise.all([
    prisma.kubernetesRelayToken.count({ where }),
    prisma.kubernetesRelayToken.findMany({
      where, orderBy: { issuedAt: 'desc' }, skip: clampPage(page) * size, take: size,
      select: {
        id: true, userId: true, userEmail: true, prefix: true, issuedAt: true, expiresAt: true,
        revokedAt: true, revokedBy: true, revokedReason: true, lastUsedAt: true, lastIp: true, calls: true, lastCallAt: true, client: true,
      },
    }),
  ])
  if (tokens.length === 0) return { total, sessions: [] }
  const streams = state === 'active'
    ? await prisma.kubernetesRelayStream.findMany({
      where: { clusterId, tokenId: { in: tokens.map(t => t.id) }, lastSeen: { gt: new Date(now.getTime() - STREAM_STALE_MS) } },
      orderBy: { startedAt: 'asc' },
      select: { id: true, tokenId: true, kind: true, resource: true, namespace: true, name: true, clientIp: true, startedAt: true },
    })
    : []
  const streamsBy = new Map<string, RelayStreamRecord[]>()
  for (const s of streams) {
    const list = streamsBy.get(s.tokenId) ?? []
    list.push({ id: s.id, kind: s.kind, resource: s.resource, namespace: s.namespace, name: s.name, clientIp: s.clientIp, startedAt: s.startedAt.toISOString() })
    streamsBy.set(s.tokenId, list)
  }
  return {
    total,
    sessions: tokens.map(t => ({
      id: t.id,
      userId: t.userId,
      userEmail: t.userEmail,
      prefix: t.prefix,
      state: t.revokedAt ? 'revoked' : t.expiresAt.getTime() <= now.getTime() ? 'expired' : 'active',
      issuedAt: t.issuedAt.toISOString(),
      expiresAt: t.expiresAt.toISOString(),
      revokedAt: t.revokedAt?.toISOString() ?? null,
      revokedBy: t.revokedBy,
      revokedReason: t.revokedReason,
      lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
      lastIp: t.lastIp,
      client: t.client || null,
      calls: t.calls,
      lastCallAt: t.lastCallAt?.toISOString() ?? null,
      streams: streamsBy.get(t.id) ?? [],
    })),
  }
}
