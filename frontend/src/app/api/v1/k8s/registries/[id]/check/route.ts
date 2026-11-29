export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireRegistry } from '@/lib/k8s/registries/routeAccess'
import { recordCheck, connOf } from '@/lib/k8s/registries/repository'
import { checkRegistry } from '@/lib/k8s/registries/check'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** Reaches the registry again and keeps the result as its last check. */
async function handlePost(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireRegistry(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const check = await checkRegistry(connOf(access.row))
  const registry = await recordCheck(access.tenantId, id, check.ok, check.error)
  return NextResponse.json({ registry })
}

export const POST = withAudit({ category: 'k8s', action: 'test', resourceType: 'containerRegistry', resourceParam: 'id' }, withPublicApiGuard("k8s-registry-check", handlePost))
