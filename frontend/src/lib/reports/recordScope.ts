// src/lib/reports/recordScope.ts
//
// Who may read, run or remove a stored report or report schedule. The
// orchestrator holds them to the tenant; the caller's own perimeter is judged
// here, on the clusters the report covers. None named means the whole fleet:
// only a caller nothing narrows reaches it.

import { NextResponse } from 'next/server'

import { orchestratorFetch, orchestratorPath } from '@/lib/orchestrator'
import { connectionReach, type ConnectionReach } from '@/lib/rbac/connectionReach'

export interface ReportRecord {
  connection_ids?: string[] | null
  type?: string
}

/** Records read from the orchestrator for one narrowed list: the page is cut after the filter. */
const NARROWED_LIST_LIMIT = 1000

export function isReportReached(record: ReportRecord | null | undefined, reach: ConnectionReach): boolean {
  if (reach.all) return true
  const ids = record?.connection_ids
  return Array.isArray(ids) && ids.length > 0 && ids.every(reach.has)
}

/** The refusal of one report or schedule, null when the caller reaches it. Reads the record only for a narrowed caller. */
export async function refuseUnreachedReport(kind: 'report' | 'schedule', id: string, permission: string): Promise<NextResponse | null> {
  const reach = await connectionReach(permission)
  if (reach.all) return null
  const record = await orchestratorFetch<ReportRecord>(
    kind === 'report' ? orchestratorPath`/reports/${id}` : orchestratorPath`/reports/schedules/${id}`,
  )
  if (isReportReached(record, reach)) return null
  return NextResponse.json({ error: kind === 'report' ? 'Report not found' : 'Schedule not found' }, { status: 404 })
}

/** The page of reports the caller reaches, in the orchestrator's own shape. */
export async function listReachedReports(
  query: { limit: number; offset: number; type: string; status: string },
  permission: string,
): Promise<unknown> {
  const reach = await connectionReach(permission)
  const params = new URLSearchParams({
    limit: String(reach.all ? query.limit : NARROWED_LIST_LIMIT),
    offset: String(reach.all ? query.offset : 0),
  })
  if (query.type) params.set('type', query.type)
  if (query.status) params.set('status', query.status)

  const page = await orchestratorFetch<{ data?: ReportRecord[] | null }>(`/reports?${params}`)
  if (reach.all) return page
  const reached = (page?.data ?? []).filter(r => isReportReached(r, reach))
  return { ...page, data: reached.slice(query.offset, query.offset + query.limit), total: reached.length, limit: query.limit, offset: query.offset }
}
