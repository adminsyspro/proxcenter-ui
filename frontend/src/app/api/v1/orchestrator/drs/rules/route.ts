// src/app/api/v1/orchestrator/drs/rules/route.ts
import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'crypto'

import { getOrchestratorClient } from '@/lib/orchestrator/client'
import { drsConnectionIds, isTenantRuleConnection, seesUnboundDrsRules } from '@/lib/orchestrator/drsRuleScope'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { withAudit } from '@/lib/audit/withAudit'

export const runtime = "nodejs"

// Transform frontend camelCase body to orchestrator snake_case
function toOrchestratorFormat(body: any) {
  return {
    // Always a fresh id: the orchestrator saves by id, so a posted one could
    // overwrite another tenant's rule without passing the ownership check.
    id: randomUUID(),
    name: body.name,
    type: body.type,
    connection_id: body.connectionId || body.connection_id || '',
    enabled: body.enabled ?? true,
    required: body.required ?? false,
    vmids: body.vmids || [],
    nodes: body.nodes || [],
    from_tag: body.fromTag || body.from_tag || false,
    from_pool: body.fromPool || body.from_pool || false,
  }
}

// GET /api/v1/orchestrator/drs/rules — tenant-filtered
export async function GET() {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_VIEW)
    if (denied) return denied

    const client = getOrchestratorClient()
    if (!client) return NextResponse.json([])

    const ruleConnectionIds = await drsConnectionIds(PERMISSIONS.AUTOMATION_VIEW)
    const seesUnbound = await seesUnboundDrsRules(PERMISSIONS.AUTOMATION_VIEW)
    const response = await client.getRules()

    // Rules of the clusters the tenant owns; a connection-less rule (older
    // versions) is the provider's to see and clean up.
    const all = Array.isArray(response.data) ? response.data : []
    const filtered = all.filter((r: any) => (r.connection_id ? ruleConnectionIds.has(r.connection_id) : seesUnbound))

    return NextResponse.json(filtered)
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to fetch affinity rules:', error)
    }

    return NextResponse.json([])
  }
}

// POST /api/v1/orchestrator/drs/rules
async function handlePost(request: NextRequest) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_MANAGE)
    if (denied) return denied

    const client = getOrchestratorClient()

    if (!client) {
      return NextResponse.json(
        { error: 'Orchestrator not configured' },
        { status: 503 }
      )
    }

    const body = await request.json()
    const rule = toOrchestratorFormat(body)

    // A rule applies to one cluster of the caller's tenant: without a
    // connection it would apply to none and be anybody's to edit.
    if (!rule.connection_id) {
      return NextResponse.json({ error: 'connectionId is required' }, { status: 400 })
    }
    if (!(await isTenantRuleConnection(rule.connection_id, PERMISSIONS.AUTOMATION_MANAGE))) {
      return NextResponse.json({ error: 'Connection not found' }, { status: 404 })
    }

    const response = await client.createRule(rule)

    return NextResponse.json(response.data)
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to create affinity rule:', error)
    }

    return NextResponse.json(
      { error: error.message || 'Failed to create rule' },
      { status: 500 }
    )
  }
}

export const POST = withAudit({ category: 'automation', resourceType: 'rule' }, handlePost)
