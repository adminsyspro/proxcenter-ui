export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { searchCatalog } from '@/lib/k8s/helm/catalog'
import { CATALOG_PAGE_SIZE, catalogFailure, invalidRequest } from '@/lib/k8s/helm/catalogInput'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

const flag = (v: string | null) => v === 'true' || v === '1'

/** Searches the Artifact Hub catalog, 20 charts a page. */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  // The catalog is public, no cluster data: a project member browses it to install in its namespaces.
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const params = new URL(req.url).searchParams
  const text = (params.get('q') ?? '').trim()
  if (text.length < 2 || text.length > 200) return invalidRequest()
  const rawPage = params.get('page')
  const page = rawPage === null ? 1 : Number(rawPage)
  if (!Number.isInteger(page) || page < 1 || page > 10_000) return invalidRequest()

  const r = await searchCatalog({ text, offset: (page - 1) * CATALOG_PAGE_SIZE, limit: CATALOG_PAGE_SIZE, official: flag(params.get('official')), verified: flag(params.get('verified')) })
  if (!r.ok) return catalogFailure(r)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-helm-catalog-search", handleGet)
