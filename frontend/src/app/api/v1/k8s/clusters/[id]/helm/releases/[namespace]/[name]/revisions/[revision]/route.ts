export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure, releaseTarget } from '@/lib/k8s/helm/routeAccess'
import { getHelmRevision } from '@/lib/k8s/server/helm'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string; namespace: string; name: string; revision: string }> }

/** One revision: notes, values, manifest and hooks, secrets masked. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id, namespace, name, revision } = await ctx.params
  const target = releaseTarget(namespace, name)
  if (!target.ok) return target.response
  const rev = Number(revision)
  if (!/^\d{1,6}$/.test(revision) || rev < 1) return NextResponse.json({ error: 'invalid_revision' }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const r = await getHelmRevision(access.input, namespace, name, rev)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-helm-release-revision", handleGet)
