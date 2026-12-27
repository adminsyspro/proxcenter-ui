import { NextResponse } from 'next/server'

import { orchestratorFetch, orchestratorPath } from '@/lib/orchestrator/client'
import { demoResponse } from '@/lib/demo/demo-api'
import { getCurrentTenantId } from '@/lib/tenant'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { ruleVisibleToTenant } from '@/lib/alerts/ruleOwners'
import { isRuleReached } from '@/lib/alerts/ruleConnection'
import { ruleAnswer } from '@/lib/alerts/ruleScope'
import { withAudit } from '@/lib/audit/withAudit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/v1/orchestrator/alerts/rules/[id]/toggle
 * Active/désactive une règle (vérifie l'appartenance au tenant)
 */
async function handlePost(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const demo = demoResponse(req)
  if (demo) return demo

  try {
    // A write needs alerts.manage (roadmap#278); ownership is verified per-rule below.
    const denied = await checkPermission(PERMISSIONS.ALERTS_MANAGE)
    if (denied) return denied

    const { id } = await params

    // Visibility derives from alert_rule_owners — same scoping as the
    // [id] GET/PUT/DELETE route. 404 on mismatch to avoid existence leak.
    const tenantId = await getCurrentTenantId()
    if (!(await ruleVisibleToTenant(id, tenantId))) {
      return NextResponse.json({ error: 'Rule not found' }, { status: 404 })
    }
    const stored = await orchestratorFetch<{ connection_id?: string }>(orchestratorPath`/alerts/rules/${id}`)
    if (!(await isRuleReached(stored?.connection_id))) {
      return NextResponse.json({ error: 'Rule not found' }, { status: 404 })
    }

    const result = await orchestratorFetch(orchestratorPath`/alerts/rules/${id}/toggle`, {
      method: 'POST'
    })


    return NextResponse.json(await ruleAnswer(result, tenantId))
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('[orchestrator/alerts/rules/[id]/toggle] POST error:', error)
    }

    return NextResponse.json(
      { error: error?.message || 'Failed to toggle rule' },
      { status: 500 }
    )
  }
}

export const POST = withAudit({ category: 'alerts', resourceType: 'rule', resourceParam: 'id', action: 'update' }, handlePost)
