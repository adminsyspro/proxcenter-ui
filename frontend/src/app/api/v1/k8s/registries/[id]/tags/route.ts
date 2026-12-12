export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireRegistry, registryFailure } from '@/lib/k8s/registries/routeAccess'
import { connOf } from '@/lib/k8s/registries/repository'
import { adapterFor } from '@/lib/k8s/registries/adapters'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { tenantInfraGuard } from '@/lib/k8s/server/tenantGuard'

type Ctx = { params: Promise<{ id: string }> }

/** Tags of one repository (`ref` as the repositories list gave it), up to 500. */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireRegistry(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const ref = new URL(req.url).searchParams.get('ref') ?? ''
  if (!ref) return NextResponse.json({ error: 'ref required' }, { status: 400 })
  try {
    return NextResponse.json(await adapterFor(connOf(access.row), undefined, await tenantInfraGuard()).tags(ref))
  } catch (e) {
    return registryFailure(e)
  }
}

export const GET = withPublicApiGuard("k8s-registry-tags", handleGet)
