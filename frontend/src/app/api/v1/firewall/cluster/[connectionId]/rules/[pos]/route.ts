export const dynamic = "force-dynamic"
// src/app/api/v1/firewall/cluster/[connectionId]/rules/[pos]/route.ts
import { NextRequest, NextResponse } from 'next/server'

import { getOrchestratorClient } from '@/lib/orchestrator/client'
import { orchestratorPath } from '@/lib/orchestrator/path'
import { refuseAmbiguousBody } from '@/lib/orchestrator/requestBody'
import { PERMISSIONS } from '@/lib/rbac'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { orchestratorOrPve } from '@/lib/firewall/withPveFallback'
import { firewallParamRefusal } from '@/lib/firewall/pathParams'
import * as pveDirect from '@/lib/firewall/pveDirect'
import { getConnectionById } from '@/lib/connections/getConnection'
import { withAudit } from '@/lib/audit/withAudit'
import { guardProviderInfra } from '@/lib/firewall/providerInfraGuard'

// PUT /api/v1/firewall/cluster/[connectionId]/rules/[pos] - Update/move cluster rule
async function putHandler(
  request: NextRequest,
  { params }: { params: Promise<{ connectionId: string; pos: string }> }
) {
  try {
    const { connectionId, pos } = await params
    const denied = await guardProviderInfra(connectionId, PERMISSIONS.NODE_MANAGE)
    if (denied) return denied
    const malformed = firewallParamRefusal({ pos })
    if (malformed) return malformed

    const body = await request.json()
    const ambiguous = refuseAmbiguousBody(body)
    if (ambiguous) return ambiguous

    const orchestrator = getOrchestratorClient()
    const result = await orchestratorOrPve(
      'firewall/cluster/rules',
      () => orchestrator.put(orchestratorPath`/firewall/cluster/${connectionId}/rules/${pos}`, body),
      async () => pveDirect.updateClusterRule(await getConnectionById(connectionId), pos, body),
    )

    return NextResponse.json(result)
  } catch (error: any) {
    console.error('Error updating cluster rule:', error)
    
return NextResponse.json(
      { error: error.message || 'Failed to update cluster rule' },
      { status: 500 }
    )
  }
}

// DELETE /api/v1/firewall/cluster/[connectionId]/rules/[pos] - Delete cluster rule
async function deleteHandler(
  request: NextRequest,
  { params }: { params: Promise<{ connectionId: string; pos: string }> }
) {
  try {
    const { connectionId, pos } = await params
    const denied = await guardProviderInfra(connectionId, PERMISSIONS.NODE_MANAGE)
    if (denied) return denied
    const malformed = firewallParamRefusal({ pos })
    if (malformed) return malformed

    const orchestrator = getOrchestratorClient()

    await orchestratorOrPve(
      'firewall/cluster/rules',
      () => orchestrator.delete(orchestratorPath`/firewall/cluster/${connectionId}/rules/${pos}`),
      async () => pveDirect.deleteClusterRule(await getConnectionById(connectionId), pos),
    )

    return NextResponse.json({ status: 'deleted' })
  } catch (error: any) {
    console.error('Error deleting cluster rule:', error)
    
return NextResponse.json(
      { error: error.message || 'Failed to delete cluster rule' },
      { status: 500 }
    )
  }
}

export const PUT = withAudit({ category: 'firewall', resourceType: 'rule', resourceParam: 'pos' }, withPublicApiGuard("fw-cluster-rule-update", putHandler))
export const DELETE = withAudit({ category: 'firewall', resourceType: 'rule', resourceParam: 'pos' }, withPublicApiGuard("fw-cluster-rule-delete", deleteHandler))
