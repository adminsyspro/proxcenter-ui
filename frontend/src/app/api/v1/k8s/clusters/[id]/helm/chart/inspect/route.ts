export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { inspectChart } from '@/lib/k8s/helm/catalog'
import { catalogFailure, invalidRequest, isCatalogName, isChartVersion } from '@/lib/k8s/helm/catalogInput'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** Reads a chart's metadata, default values and schema; nothing is installed. */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  // The catalog is public, no cluster data: a project member browses it to install in its namespaces.
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const body = await req.json().catch(() => null)
  const source = body?.source
  const version = body?.version
  if (source?.type !== 'artifacthub' || !isCatalogName(source.repo) || !isCatalogName(source.chart)) return invalidRequest()
  if (version !== undefined && version !== null && !isChartVersion(version)) return invalidRequest()

  // The request's signal: a request the browser drops aborts the orchestrator call and frees its slot.
  const r = await inspectChart({ type: 'artifacthub', repo: source.repo, chart: source.chart }, version ?? undefined, req.signal)
  if (!r.ok) return catalogFailure(r)
  return NextResponse.json(r.value)
}

export const POST = withPublicApiGuard("k8s-helm-chart-inspect", handlePost)
