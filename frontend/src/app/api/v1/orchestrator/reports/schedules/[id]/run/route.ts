// src/app/api/v1/orchestrator/reports/schedules/[id]/run/route.ts
import { NextRequest, NextResponse } from 'next/server'

import { orchestratorFetch, orchestratorPath } from '@/lib/orchestrator'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { refuseUnreachedReport } from '@/lib/reports/recordScope'
import { assertReportTypeAllowed } from '@/lib/reports/tenantScope'
import { withAudit } from '@/lib/audit/withAudit'

export const runtime = 'nodejs'

// POST /api/v1/orchestrator/reports/schedules/[id]/run - Run schedule now.
// Tenant ownership is enforced by the orchestrator (X-Tenant-ID header set
// by orchestratorFetch returns 404 for cross-tenant ids).
async function handlePost(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const denied = await checkPermission(PERMISSIONS.REPORTS_MANAGE)
    if (denied) return denied

    const { id } = await params
    const unreached = await refuseUnreachedReport('schedule', id, PERMISSIONS.REPORTS_MANAGE)
    if (unreached) return unreached
    const schedule = await orchestratorFetch<{ type?: string }>(orchestratorPath`/reports/schedules/${id}`)
    const typeDenied = await assertReportTypeAllowed(schedule?.type)
    if (typeDenied) return typeDenied

    const data = await orchestratorFetch(orchestratorPath`/reports/schedules/${id}/run`, {
      method: 'POST'
    })

    return NextResponse.json(data, { status: 202 })
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to run schedule:', error)
    }
    return NextResponse.json(
      { error: error.message || 'Failed to run schedule' },
      { status: 500 }
    )
  }
}

export const POST = withAudit({ category: 'alerts', resourceType: 'schedule', resourceParam: 'id', action: 'run' }, handlePost)
