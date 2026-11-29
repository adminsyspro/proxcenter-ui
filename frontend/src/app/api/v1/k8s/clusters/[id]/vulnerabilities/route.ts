export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { listVulnerabilities } from '@/lib/k8s/server/vulnerabilities'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** Trivy Operator's vulnerability reports of the cluster, one per workload container, worst first. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const r = await listVulnerabilities(access.input)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-vulnerabilities", handleGet)
