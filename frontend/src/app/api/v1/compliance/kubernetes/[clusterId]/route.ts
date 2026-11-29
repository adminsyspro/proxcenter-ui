// GET /api/v1/compliance/kubernetes/[clusterId]: the cluster's audit, its
// score and its standing against each framework. ?refresh=1 reads the
// cluster again (not more than once every 30 s).
import { NextResponse } from 'next/server'
import { requireAuditedCluster } from '@/lib/k8s/audit/routeAccess'
import { auditCluster, auditView, listClusterAcceptances } from '@/lib/k8s/audit/service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const STATUS_BY_ERROR: Record<string, number> = { forbidden: 403, auth_failed: 502, unreachable: 502, config: 502, not_found: 502 }

type Ctx = { params: Promise<{ clusterId: string }> }

export async function GET(req: Request, ctx: Ctx) {
  const { clusterId } = await ctx.params
  const access = await requireAuditedCluster(clusterId)
  if (!access.ok) return access.response
  const refresh = new URL(req.url).searchParams.get('refresh') === '1'
  const entry = await auditCluster(access.tenantId, access.input, refresh)
  if ('errorCode' in entry) return NextResponse.json({ error: entry.errorCode }, { status: STATUS_BY_ERROR[entry.errorCode] ?? 502 })
  const view = auditView(entry, await listClusterAcceptances(access.tenantId, clusterId))
  return NextResponse.json({ cluster: access.cluster, ...view })
}
