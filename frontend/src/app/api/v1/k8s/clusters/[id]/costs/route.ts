export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { getCosts } from '@/lib/k8s/server/costs'
import { getClusterRates } from '@/lib/k8s/costs/ratesRepo'
import { isCostAggregate, isCostWindow } from '@/lib/k8s/costs/model'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** OpenCost's cost allocation of the cluster: ?window=24h|7d|30d&aggregate=namespace|controller|node. */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const q = new URL(req.url).searchParams
  const window = q.get('window') ?? '7d'
  const aggregate = q.get('aggregate') ?? 'namespace'
  if (!isCostWindow(window) || !isCostAggregate(aggregate)) return NextResponse.json({ error: 'invalid_query' }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  // The cluster's ProxCenter prices when set, else OpenCost's own.
  const rates = await getClusterRates(access.tenantId, id)
  const r = await getCosts(access.input, window, aggregate, rates)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-costs", handleGet)
