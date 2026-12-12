export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { detectIntegrations } from '@/lib/k8s/server/integrations'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** Which optional components the cluster runs (Trivy Operator, OpenCost), so the explorer shows only those. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const r = await detectIntegrations(access.input)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-integrations", handleGet)
