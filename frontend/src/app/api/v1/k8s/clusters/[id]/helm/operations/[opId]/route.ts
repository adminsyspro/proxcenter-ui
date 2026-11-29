export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { getHelmOperation } from '@/lib/k8s/helm/actions'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string; opId: string }> }

const OP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A rollback or an uninstall started on this cluster: running, succeeded or failed. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id, opId } = await ctx.params
  if (!OP_ID.test(opId)) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const r = await getHelmOperation(opId)
  // An operation of another cluster of the tenant is not this cluster's.
  if (!r.ok) return NextResponse.json({ error: r.code, message: r.error }, { status: r.status })
  if (r.value.clusterId !== id) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-helm-operation", handleGet)
