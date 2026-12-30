export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { detectIntegrations, detectProjectIntegrations } from '@/lib/k8s/server/integrations'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/**
 * Which optional components the cluster runs (Trivy Operator, OpenCost,
 * Kyverno...), so the explorer shows only those. A project member learns
 * only whether Kyverno runs, the one view it has of them.
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const r = access.scope.all ? await detectIntegrations(access.input) : await detectProjectIntegrations(access.input)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-integrations", handleGet)
