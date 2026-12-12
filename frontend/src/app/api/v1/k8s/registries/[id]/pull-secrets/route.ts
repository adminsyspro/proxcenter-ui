export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireRegistry } from '@/lib/k8s/registries/routeAccess'
import { connOf } from '@/lib/k8s/registries/repository'
import { pullSecretsOfRegistry } from '@/lib/k8s/registries/pullSecrets'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { inPerimeter, k8sClusterPerimeter } from '@/lib/k8s/requireK8sPermission'

type Ctx = { params: Promise<{ id: string }> }

/**
 * The image pull secrets ProxCenter wrote for this registry in the clusters
 * of the tenant the caller may view, whether each still holds the registry's current credentials, and
 * how each cluster was read. Never a secret's content.
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireRegistry(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  // The registry is shared by the tenant; the clusters read are the caller's own perimeter.
  const perimeter = await k8sClusterPerimeter(PERMISSIONS.K8S_VIEW)
  if ('response' in perimeter) return perimeter.response
  return NextResponse.json(await pullSecretsOfRegistry(access.tenantId, { id: access.row.id, name: access.row.name }, connOf(access.row), clusterId => inPerimeter(perimeter, clusterId)))
}

export const GET = withPublicApiGuard("k8s-registry-pull-secrets", handleGet)
