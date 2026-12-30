// src/lib/backups/restoreDrills/visibility.ts
//
// Which drills and schedules a caller may read. A drill restores a guest on
// its target node: backup.view is judged there, as the rights that start one
// are. A caller nothing narrows keeps the orchestrator's own pages.

import { getCurrentRbacInfraScope, PERMISSIONS } from '@/lib/rbac'
import { isFlatRecordVisible } from '@/lib/rbac/infraScope'

interface OnNode {
  connection_id?: string
  node?: string
}

interface Page<T> {
  data: T[]
  total: number
}

/** The orchestrator caps a page at 100 rows. */
const BATCH = 100
/** Rows read at most to fill one page of a narrowed caller. */
const MAX_ROWS = 1000

/** The predicate of the visible rows, null when nothing narrows the caller. */
async function drillFilter(): Promise<((row: OnNode) => boolean) | null> {
  const scope = await getCurrentRbacInfraScope(PERMISSIONS.BACKUP_VIEW)
  if (scope === null) return null
  // A tag or pool grant names guests, never the node a drill runs on.
  const strict = { ...scope, guestDerived: false }
  return row => isFlatRecordVisible(strict, { connId: row.connection_id, node: row.node })
}

export async function mayReadDrill(row: OnNode | null | undefined): Promise<boolean> {
  const visible = await drillFilter()
  return visible === null || (!!row && visible(row))
}

function pageOf<T>(res: { data?: { data?: T[]; total?: number } }): Page<T> {
  const data = Array.isArray(res.data?.data) ? res.data.data : []
  return { data, total: Number.isInteger(res.data?.total) ? Number(res.data?.total) : data.length }
}

export async function listVisibleDrills<T extends OnNode>(
  read: (limit: number, offset: number) => Promise<{ data?: { data?: T[]; total?: number } }>,
  limit: number,
  offset: number,
): Promise<Page<T>> {
  const visible = await drillFilter()
  if (visible === null) return pageOf(await read(limit, offset))

  const rows: T[] = []
  for (let from = 0; from < MAX_ROWS; from += BATCH) {
    const page = pageOf(await read(BATCH, from))
    rows.push(...page.data.filter(visible))
    if (page.data.length < BATCH) break
  }
  return { data: rows.slice(offset, offset + limit), total: rows.length }
}
