export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireRegistry } from '@/lib/k8s/registries/routeAccess'
import { tenantImageIndex, usesOfRegistry } from '@/lib/k8s/registries/usage'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** Workloads of the tenant's clusters running this registry's images, by repository. */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireRegistry(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const refresh = new URL(req.url).searchParams.get('refresh') === '1'
  const index = await tenantImageIndex(access.tenantId, refresh)
  return NextResponse.json({
    uses: usesOfRegistry(index, access.row.registryHost),
    clusters: index.clusters,
    readAt: new Date(index.readAt).toISOString(),
  })
}

export const GET = withPublicApiGuard("k8s-registry-usage", handleGet)
