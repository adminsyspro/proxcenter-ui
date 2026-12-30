// src/app/api/v1/orchestrator/reports/route.ts
import { NextRequest, NextResponse } from 'next/server'

import { orchestratorFetch } from '@/lib/orchestrator'
import { REPORT_GENERATE } from '@/lib/orchestrator/bodyShapes'
import { readKnownFields } from '@/lib/orchestrator/requestBody'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { applyReportRequestScope } from '@/lib/reports/connectionScope'
import { listReachedReports } from '@/lib/reports/recordScope'
import { withAudit } from '@/lib/audit/withAudit'

export const runtime = 'nodejs'

// GET /api/v1/orchestrator/reports - List reports.
// Tenant scoping is enforced by the orchestrator via the X-Tenant-ID header
// injected in orchestratorFetch; the caller's own clusters are judged by
// listReachedReports.
export async function GET(request: NextRequest) {
  try {
    const denied = await checkPermission(PERMISSIONS.REPORTS_VIEW)
    if (denied) return denied

    const { searchParams } = new URL(request.url)
    const query = {
      limit: Math.max(1, Number.parseInt(searchParams.get('limit') || '', 10) || 50),
      offset: Math.max(0, Number.parseInt(searchParams.get('offset') || '', 10) || 0),
      type: searchParams.get('type') || '',
      status: searchParams.get('status') || '',
    }

    return NextResponse.json(await listReachedReports(query, PERMISSIONS.REPORTS_VIEW))
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to get reports:', error)
    }
    return NextResponse.json(
      { error: error.message || 'Failed to get reports' },
      { status: 500 }
    )
  }
}

// POST /api/v1/orchestrator/reports - Generate a new report (scoped to tenant connections)
async function handlePost(request: NextRequest) {
  try {
    const denied = await checkPermission(PERMISSIONS.REPORTS_MANAGE)
    if (denied) return denied

    const read = readKnownFields(await request.json(), REPORT_GENERATE)
    if ('response' in read) return read.response
    const { body } = read

    // Enforce the report-type allow-list + resolve the connection scope (vDC
    // forced to its slice, provider narrow-only, 'vdc' type cleared). Authoritative.
    const scopeDenied = await applyReportRequestScope(body)
    if (scopeDenied) return scopeDenied

    const data = await orchestratorFetch('/reports', {
      method: 'POST',
      body
    })

    return NextResponse.json(data, { status: 202 })
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to generate report:', error)
    }
    return NextResponse.json(
      { error: error.message || 'Failed to generate report' },
      { status: 500 }
    )
  }
}

export const POST = withAudit({ category: 'alerts', resourceType: 'report' }, handlePost)
