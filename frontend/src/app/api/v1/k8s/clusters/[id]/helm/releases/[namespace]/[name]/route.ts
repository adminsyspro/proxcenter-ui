export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requireHelmRelease, readFailure, releaseTarget } from '@/lib/k8s/helm/routeAccess'
import { getHelmHistory } from '@/lib/k8s/server/helm'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string; namespace: string; name: string }> }

/** The revisions of one release, newest first. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id, namespace, name } = await ctx.params
  const target = releaseTarget(namespace, name)
  if (!target.ok) return target.response
  const access = await requireHelmRelease(id, namespace)
  if (!access.ok) return access.response
  const r = await getHelmHistory(access.input, namespace, name)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-helm-release-history", handleGet)
