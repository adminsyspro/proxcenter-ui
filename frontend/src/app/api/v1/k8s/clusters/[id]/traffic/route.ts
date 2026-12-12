export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { isNamespace } from '@/lib/k8s/helm/release'
import { getTraffic } from '@/lib/k8s/server/traffic'
import { isIstioWindow } from '@/lib/k8s/traffic/istio'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/**
 * Who talks to whom in the cluster, from Hubble's latest flows and Istio's metrics: ?namespace= keeps the
 * traffic from or to one namespace, ?window=15m|1h|24h sets Istio's window (15m by default).
 */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const q = new URL(req.url).searchParams
  const namespace = q.get('namespace') || undefined
  const window = q.get('window') ?? '15m'
  if ((namespace !== undefined && !isNamespace(namespace)) || !isIstioWindow(window)) return NextResponse.json({ error: 'invalid_query' }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const r = await getTraffic(access.input, namespace, window)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-traffic", handleGet)
