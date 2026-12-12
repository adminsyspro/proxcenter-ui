export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { readClusterCertificates } from '@/lib/k8s/server/certificates'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** Expiry of the API server's certificate, of the authority and of ProxCenter's client certificate. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  return NextResponse.json(await readClusterCertificates(access.input))
}

export const GET = withPublicApiGuard("k8s-certificates", handleGet)
