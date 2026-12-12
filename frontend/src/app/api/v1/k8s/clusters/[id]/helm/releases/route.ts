export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { listHelmReleases } from '@/lib/k8s/server/helm'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { withAudit } from '@/lib/audit/withAudit'
import { handleReleaseWrite } from '@/lib/k8s/helm/releaseWrite'

type Ctx = { params: Promise<{ id: string }> }

/** The cluster's Helm releases, each with its latest revision; a project member's, those of its projects' namespaces. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const r = await listHelmReleases(access.input)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  const scope = access.scope
  if (scope.all) return NextResponse.json(r.value)
  return NextResponse.json({ ...r.value, releases: r.value.releases.filter(x => scope.namespaces.has(x.namespace)) })
}

export const GET = withPublicApiGuard("k8s-helm-releases", handleGet)

/**
 * Starts `helm install` of a catalog chart, in the orchestrator; 202 with the
 * operation to follow. The body's values are the editor's whole values.yaml:
 * only their delta against the chart's defaults is sent.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  return handleReleaseWrite(req, 'install', { id })
}

// The handler audits every outcome itself, without the values: withAudit never writes its own row (which would keep the body).
export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesHelmRelease' }, withPublicApiGuard("k8s-helm-release-install", handlePost))
