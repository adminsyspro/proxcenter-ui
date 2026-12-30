export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { namespaceInScope } from '@/lib/k8s/namespaceScope'
import { getHelmOperation } from '@/lib/k8s/helm/actions'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string; opId: string }> }

const OP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * A Helm operation started on this cluster: running, succeeded or failed. A
 * project member follows those of its projects' namespaces.
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id, opId } = await ctx.params
  if (!OP_ID.test(opId)) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const r = await getHelmOperation(opId)
  // An operation of another cluster of the tenant is not this cluster's.
  if (!r.ok) return NextResponse.json({ error: r.code, message: r.error }, { status: r.status })
  if (r.value.clusterId !== id || !namespaceInScope(access.scope, r.value.namespace)) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-helm-operation", handleGet)
