// GET /api/v1/compliance/kubernetes/[clusterId]: the cluster's audit, its
// score and its standing against each framework, and the checks a Kyverno
// rule in Enforce guards (`enforcedBy`, check id to rule). ?refresh=1 reads the
// cluster again (not more than once every 30 s).
import { NextResponse } from 'next/server'
import { requireAuditedCluster } from '@/lib/k8s/audit/routeAccess'
import { auditCluster, auditView, listClusterAcceptances } from '@/lib/k8s/audit/service'
import { CHECK_OF_RULE } from '@/lib/k8s/policies/catalog'
import { enforcedRules } from '@/lib/k8s/policies/settings'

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
  const [acceptances, enforced] = await Promise.all([listClusterAcceptances(access.tenantId, clusterId), enforcedRules(access.tenantId, clusterId)])
  const view = auditView(entry, acceptances)
  // The checks a Kyverno rule in Enforce now guards: read from ProxCenter's settings, no cluster call.
  const enforcedBy = Object.fromEntries(enforced.flatMap(rule => (CHECK_OF_RULE[rule] ? [[CHECK_OF_RULE[rule], rule]] : [])))
  return NextResponse.json({ cluster: access.cluster, ...view, enforcedBy })
}
