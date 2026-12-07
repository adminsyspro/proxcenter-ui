export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireRegistry } from '@/lib/k8s/registries/routeAccess'
import { connOf } from '@/lib/k8s/registries/repository'
import { pullSecretsOfRegistry } from '@/lib/k8s/registries/pullSecrets'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/**
 * The image pull secrets ProxCenter wrote for this registry in the tenant's
 * clusters, whether each still holds the registry's current credentials, and
 * how each cluster was read. Never a secret's content.
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireRegistry(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  return NextResponse.json(await pullSecretsOfRegistry(access.tenantId, { id: access.row.id, name: access.row.name }, connOf(access.row)))
}

export const GET = withPublicApiGuard("k8s-registry-pull-secrets", handleGet)
