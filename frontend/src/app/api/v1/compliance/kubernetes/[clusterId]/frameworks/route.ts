// GET /api/v1/compliance/kubernetes/[clusterId]/frameworks: the cluster's
// standing against each framework, CIS Kubernetes Benchmark included (the
// Frameworks tab's cards). Same cached audit as the Hardening tab's.
import { NextResponse } from 'next/server'
import { requireAuditedCluster } from '@/lib/k8s/audit/routeAccess'
import { auditCluster, frameworkAssessments, listClusterAcceptances } from '@/lib/k8s/audit/service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ clusterId: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const { clusterId } = await ctx.params
  const access = await requireAuditedCluster(clusterId)
  if (!access.ok) return access.response
  const entry = await auditCluster(access.tenantId, access.input)
  if ('errorCode' in entry) return NextResponse.json({ error: entry.errorCode }, { status: entry.errorCode === 'forbidden' ? 403 : 502 })
  return NextResponse.json({ data: frameworkAssessments(entry, await listClusterAcceptances(access.tenantId, clusterId)), nodes: [] })
}
