export const runtime = 'nodejs'

import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { handleReleaseWrite } from '@/lib/k8s/helm/releaseWrite'

type Ctx = { params: Promise<{ id: string; namespace: string; name: string }> }

/**
 * Starts `helm upgrade` of the release to a catalog chart, in the orchestrator;
 * 202 with the operation to follow. A mask left in the values is put back to
 * the release's real value at its own path, server side.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id, namespace, name } = await ctx.params
  return handleReleaseWrite(req, 'upgrade', { id, namespace, name })
}

// The handler audits every outcome itself, without the values: withAudit never writes its own row (which would keep the body).
export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesHelmRelease' }, withPublicApiGuard("k8s-helm-release-upgrade", handlePost))
