// /api/v1/k8s/clusters/[id]/policies/violations
// What the policy reports hold that did not pass: for whoever sees the whole
// cluster, every namespace and the cluster-scoped report; for a project
// member, the namespaces of its projects only, one list each. Read when the
// Policies view opens, kept a minute per cluster and scope; no polling.
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { readViolations } from '@/lib/k8s/policies/cluster'

type Ctx = { params: Promise<{ id: string }> }

async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const r = await readViolations(access.input, access.scope)
  if (!r.ok) return readFailure(r.errorCode)
  return NextResponse.json({ ...r.value, scope: access.scope.all ? 'cluster' : 'projects' }, { headers: { 'Cache-Control': 'no-store' } })
}

export const GET = handleGet
