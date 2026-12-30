export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { getCatalogPackage } from '@/lib/k8s/helm/catalog'
import { catalogFailure, invalidRequest, isCatalogName, isChartVersion } from '@/lib/k8s/helm/catalogInput'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** One catalog chart: readme, versions and images. */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  // The catalog is public, no cluster data: a project member browses it to install in its namespaces.
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const params = new URL(req.url).searchParams
  const repo = params.get('repo')
  const chart = params.get('chart')
  const version = params.get('version')
  if (!isCatalogName(repo) || !isCatalogName(chart)) return invalidRequest()
  if (version !== null && !isChartVersion(version)) return invalidRequest()

  const r = await getCatalogPackage(repo, chart, version ?? undefined)
  if (!r.ok) return catalogFailure(r)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-helm-catalog-package", handleGet)
