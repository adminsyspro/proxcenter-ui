/**
 * Which stored alerts the dashboard cannot judge on this pass.
 *
 * The dashboard resolves every active alert it did not raise again. An alert
 * of a connection it could not read (cluster unreachable, API timing out) is
 * not raised again either, and was resolved as if the problem had gone: the
 * health alert of a cluster that had just become unreachable turned
 * `resolved` two minutes later (lab, 03/12). Such alerts stay as they are
 * until the connection is read again.
 *
 * A stored alert names its connection by `source` (the connection name for
 * node and PBS alerts) or by `entityId` (the connection id for cluster and
 * Ceph alerts, whose `source` is the Proxmox cluster name).
 */

import type { Prisma } from '@prisma/client'

export interface UnreadAlertScope {
  sources: string[]
  entityIds: string[]
}

interface ReadConnection {
  id: string
  name?: string | null
}

/** A connection whose read failed (`read` false) holds back its alerts. */
export function unreadAlertScope(connections: { conn: ReadConnection; read: boolean }[]): UnreadAlertScope {
  const sources = new Set<string>()
  const entityIds = new Set<string>()
  for (const { conn, read } of connections) {
    if (read) continue
    sources.add(conn.id)
    if (conn.name) sources.add(conn.name)
    entityIds.add(conn.id)
  }

  return { sources: [...sources], entityIds: [...entityIds] }
}

/** The `where` of the auto-resolve: active, not seen again, not held back. */
export function autoResolveWhere(currentFingerprints: string[], seenBefore: Date, unread: UnreadAlertScope): Prisma.AlertWhereInput {
  const where: Prisma.AlertWhereInput = { status: 'active' }
  if (currentFingerprints.length > 0) where.fingerprint = { notIn: currentFingerprints }
  where.lastSeenAt = { lt: seenBefore }

  const heldBack: Prisma.AlertWhereInput[] = []
  if (unread.sources.length > 0) heldBack.push({ source: { notIn: unread.sources } })
  // entity_id NOT IN (...) is NULL for a row without entity: keep those rows.
  if (unread.entityIds.length > 0) heldBack.push({ OR: [{ entityId: null }, { entityId: { notIn: unread.entityIds } }] })
  if (heldBack.length > 0) where.AND = heldBack

  return where
}
