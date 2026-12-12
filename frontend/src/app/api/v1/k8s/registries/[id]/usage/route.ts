export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireRegistry } from '@/lib/k8s/registries/routeAccess'
import { tenantImageIndex, usesOfRegistry } from '@/lib/k8s/registries/usage'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { inPerimeter, k8sClusterPerimeter } from '@/lib/k8s/requireK8sPermission'

type Ctx = { params: Promise<{ id: string }> }

/** Workloads running this registry's images, by repository, in the clusters of the tenant the caller may view. */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireRegistry(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const refresh = new URL(req.url).searchParams.get('refresh') === '1'
  // The registry is shared by the tenant; what is shown of its use stops at
  // the clusters the caller may view (the index itself is the tenant's, cached).
  const perimeter = await k8sClusterPerimeter(PERMISSIONS.K8S_VIEW)
  if ('response' in perimeter) return perimeter.response
  const all = await tenantImageIndex(access.tenantId, refresh)
  const index = { ...all, images: all.images.filter(i => inPerimeter(perimeter, i.clusterId)), clusters: all.clusters.filter(c => inPerimeter(perimeter, c.clusterId)) }
  return NextResponse.json({
    uses: usesOfRegistry(index, access.row.registryHost),
    clusters: index.clusters,
    readAt: new Date(index.readAt).toISOString(),
  })
}

export const GET = withPublicApiGuard("k8s-registry-usage", handleGet)
