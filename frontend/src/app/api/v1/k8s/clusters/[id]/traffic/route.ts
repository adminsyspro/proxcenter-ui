export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { isNamespace } from '@/lib/k8s/helm/release'
import { getTraffic } from '@/lib/k8s/server/traffic'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** Who talks to whom in the cluster, from Hubble's latest flows: ?namespace= keeps the flows from or to one namespace. */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const namespace = new URL(req.url).searchParams.get('namespace') || undefined
  if (namespace !== undefined && !isNamespace(namespace)) return NextResponse.json({ error: 'invalid_query' }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const r = await getTraffic(access.input, namespace)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-traffic", handleGet)
