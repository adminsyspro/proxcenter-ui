// src/app/api/v1/orchestrator/reports/schedules/[id]/route.ts
import { NextRequest, NextResponse } from 'next/server'

import { orchestratorFetch, orchestratorPath } from '@/lib/orchestrator'
import { REPORT_SCHEDULE } from '@/lib/orchestrator/bodyShapes'
import { readKnownFields } from '@/lib/orchestrator/requestBody'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { refuseUnreachedReport } from '@/lib/reports/recordScope'
import { applyReportRequestScope } from '@/lib/reports/connectionScope'
import { withAudit } from '@/lib/audit/withAudit'

export const runtime = 'nodejs'

// Tenant ownership of the schedule is enforced by the orchestrator: requests
// arrive with X-Tenant-ID and the backend returns 404 for cross-tenant ids.
// The connection_id-based guard that lived here used the wrong field name
// (singular vs the persisted plural array) and is no longer needed.

// GET /api/v1/orchestrator/reports/schedules/[id] - Get a single schedule
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const denied = await checkPermission(PERMISSIONS.REPORTS_VIEW)
    if (denied) return denied

    const { id } = await params
    const unreached = await refuseUnreachedReport('schedule', id, PERMISSIONS.REPORTS_VIEW)
    if (unreached) return unreached
    const data = await orchestratorFetch(orchestratorPath`/reports/schedules/${id}`)
    return NextResponse.json(data)
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to get schedule:', error)
    }
    return NextResponse.json(
      { error: error.message || 'Failed to get schedule' },
      { status: 500 }
    )
  }
}

// PUT /api/v1/orchestrator/reports/schedules/[id] - Update a schedule
async function handlePut(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const denied = await checkPermission(PERMISSIONS.REPORTS_MANAGE)
    if (denied) return denied

    const { id } = await params
    const unreached = await refuseUnreachedReport('schedule', id, PERMISSIONS.REPORTS_MANAGE)
    if (unreached) return unreached
    const read = readKnownFields(await request.json(), REPORT_SCHEDULE)
    if ('response' in read) return read.response
    const { body } = read

    // Enforce the report-type allow-list + resolve the connection scope (vDC
    // forced to its slice, provider narrow-only, 'vdc' type cleared). Authoritative.
    // An update that names no type is judged on the stored one.
    const type = body.type ?? (await orchestratorFetch<{ type?: string }>(orchestratorPath`/reports/schedules/${id}`))?.type
    const scopeDenied = await applyReportRequestScope(body, type)
    if (scopeDenied) return scopeDenied

    const data = await orchestratorFetch(orchestratorPath`/reports/schedules/${id}`, {
      method: 'PUT',
      body
    })

    return NextResponse.json(data)
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to update schedule:', error)
    }
    return NextResponse.json(
      { error: error.message || 'Failed to update schedule' },
      { status: 500 }
    )
  }
}

// DELETE /api/v1/orchestrator/reports/schedules/[id] - Delete a schedule
async function handleDelete(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const denied = await checkPermission(PERMISSIONS.REPORTS_MANAGE)
    if (denied) return denied

    const { id } = await params
    const unreached = await refuseUnreachedReport('schedule', id, PERMISSIONS.REPORTS_MANAGE)
    if (unreached) return unreached
    const data = await orchestratorFetch(orchestratorPath`/reports/schedules/${id}`, {
      method: 'DELETE'
    })

    return NextResponse.json(data)
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to delete schedule:', error)
    }
    return NextResponse.json(
      { error: error.message || 'Failed to delete schedule' },
      { status: 500 }
    )
  }
}

export const PUT = withAudit({ category: 'alerts', resourceType: 'schedule', resourceParam: 'id' }, handlePut)
export const DELETE = withAudit({ category: 'alerts', resourceType: 'schedule', resourceParam: 'id' }, handleDelete)
