// src/app/api/v1/orchestrator/reports/schedules/route.ts
import { NextRequest, NextResponse } from 'next/server'

import { orchestratorFetch } from '@/lib/orchestrator'
import { REPORT_SCHEDULE } from '@/lib/orchestrator/bodyShapes'
import { readKnownFields } from '@/lib/orchestrator/requestBody'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { connectionReach } from '@/lib/rbac/connectionReach'
import { applyReportRequestScope } from '@/lib/reports/connectionScope'
import { isReportReached, type ReportRecord } from '@/lib/reports/recordScope'
import { withAudit } from '@/lib/audit/withAudit'

export const runtime = 'nodejs'

// GET /api/v1/orchestrator/reports/schedules - List schedules.
// Tenant scoping is enforced by the orchestrator via the X-Tenant-ID header.
export async function GET() {
  try {
    const denied = await checkPermission(PERMISSIONS.REPORTS_VIEW)
    if (denied) return denied

    const [data, reach] = await Promise.all([
      orchestratorFetch<ReportRecord[] | { data?: ReportRecord[] }>('/reports/schedules'),
      connectionReach(PERMISSIONS.REPORTS_VIEW),
    ])
    if (reach.all) return NextResponse.json(data)

    const reached = (rows: ReportRecord[] | undefined) => (rows ?? []).filter(s => isReportReached(s, reach))
    return NextResponse.json(Array.isArray(data) ? reached(data) : { ...data, data: reached(data?.data) })
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to get schedules:', error)
    }
    return NextResponse.json(
      { error: error.message || 'Failed to get schedules' },
      { status: 500 }
    )
  }
}

// POST /api/v1/orchestrator/reports/schedules - Create a new schedule
async function handlePost(request: NextRequest) {
  try {
    const denied = await checkPermission(PERMISSIONS.REPORTS_MANAGE)
    if (denied) return denied

    const read = readKnownFields(await request.json(), REPORT_SCHEDULE)
    if ('response' in read) return read.response
    const { body } = read

    // Enforce the report-type allow-list + resolve the connection scope (vDC
    // forced to its slice, provider narrow-only, 'vdc' type cleared). Authoritative.
    const scopeDenied = await applyReportRequestScope(body)
    if (scopeDenied) return scopeDenied

    const data = await orchestratorFetch('/reports/schedules', {
      method: 'POST',
      body
    })

    return NextResponse.json(data, { status: 201 })
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to create schedule:', error)
    }
    return NextResponse.json(
      { error: error.message || 'Failed to create schedule' },
      { status: 500 }
    )
  }
}

export const POST = withAudit({ category: 'alerts', resourceType: 'schedule' }, handlePost)
