export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { getVulnerabilityReport } from '@/lib/k8s/server/vulnerabilities'
import { isNamespaceName, isObjectName } from '@/lib/k8s/gitops/model'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string; namespace: string; name: string }> }

/** One vulnerability report with every finding, most severe first. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id, namespace, name } = await ctx.params
  if (!isNamespaceName(namespace) || !isObjectName(name)) return NextResponse.json({ error: 'invalid_target' }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const r = await getVulnerabilityReport(access.input, namespace, name)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  return NextResponse.json(r.value)
}

export const GET = withPublicApiGuard("k8s-vulnerability-report", handleGet)
