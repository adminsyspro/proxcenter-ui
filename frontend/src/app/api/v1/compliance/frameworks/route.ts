// GET /api/v1/compliance/frameworks?connectionId=
// Returns a FrameworkAssessment for each registered compliance framework,
// scored against the raw (unfiltered) hardening checks for the connection.
import { NextResponse } from 'next/server'

import { getConnectionById } from '@/lib/connections/getConnection'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { requireEnterprise } from '@/lib/auth/requireEnterprise'
import { getConnectionOwnerPrisma } from '@/lib/connections/ownerPrisma'
import { verifyConnectionOwnership, getCurrentTenantId } from '@/lib/tenant'
import { denyIaasTenant } from '@/lib/tenant/iaasGuard'
import { getHardeningData } from '@/lib/compliance/collectionCache'
import { runAllChecks } from '@/lib/compliance/hardening'
import { FRAMEWORKS, getCrosswalk } from '@/lib/compliance/frameworks'
import { assessFramework } from '@/lib/compliance/frameworkAssessment'
import { applyRiskAcceptances, listRiskAcceptances } from '@/lib/compliance/riskAcceptance'
import { computeNodeBreakdown } from '@/lib/compliance/nodeBreakdown'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url)
    const connectionId = searchParams.get('connectionId')
    if (!connectionId) {
      return NextResponse.json({ error: 'connectionId required' }, { status: 400 })
    }

    // Guard 1: Enterprise-only feature
    const entGuard = await requireEnterprise()
    if (entGuard) return entGuard

    // The whole cluster, over SSH too: not for an IaaS tenant, whose vDC
    // binding would otherwise hand it the provider's connection.
    const iaasDenied = await denyIaasTenant()
    if (iaasDenied) return iaasDenied

    // Guard 2: Tenant ownership (matches hardening route pattern)
    const ownershipError = await verifyConnectionOwnership(connectionId)
    if (ownershipError) return ownershipError

    // Guard 3: RBAC
    const denied = await checkPermission(PERMISSIONS.ADMIN_COMPLIANCE, 'connection', connectionId)
    if (denied) return denied

    // Resolve connection
    const conn = await getConnectionById(connectionId)
    if (!conn) {
      return NextResponse.json({ error: 'connection not found' }, { status: 404 })
    }

    // Look up SSH setting (mirrors hardening route lines 45-48)
    const prisma = await getConnectionOwnerPrisma(connectionId, PERMISSIONS.ADMIN_COMPLIANCE)
    const connectionRecord = await prisma.connection.findUnique({
      where: { id: connectionId },
      select: { sshEnabled: true },
    })

    // Collect raw data, or reuse the collection another compliance screen just made
    const tenantId = await getCurrentTenantId()
    const { data: hardeningData, collectedAt } = await getHardeningData({
      tenantId,
      connectionId,
      conn,
      sshEnabled: !!connectionRecord?.sshEnabled,
    })

    // Run ALL checks (no profile, no weighting) and assess against each framework
    const checks = applyRiskAcceptances(runAllChecks(hardeningData), await listRiskAcceptances(tenantId, connectionId))
    const assessments = FRAMEWORKS.map(def => assessFramework(checks, def, getCrosswalk(def.id)))

    // Per-node breakdown: re-run checks for each node using a node-scoped slice
    const nodes = computeNodeBreakdown(hardeningData)

    return NextResponse.json({ data: assessments, nodes, collectedAt: collectedAt.toISOString() })
  } catch (e: any) {
    console.error('Error running framework assessments:', e?.message)
    return NextResponse.json({ error: e?.message || 'Internal server error' }, { status: 500 })
  }
}
