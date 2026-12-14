export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { helmWriteAs, requireHelmCluster, releaseTarget, readFailure } from '@/lib/k8s/helm/routeAccess'
import { getHelmRevisionNumbers } from '@/lib/k8s/server/helm'
import { startHelmUninstall } from '@/lib/k8s/helm/actions'
import { deleteReleaseSource } from '@/lib/k8s/helm/sourceRepo'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string; namespace: string; name: string }> }

/** Starts `helm uninstall`, in the orchestrator; 202 with the operation to follow. */
async function handlePost(req: Request, ctx: Ctx) {
  const { id, namespace, name } = await ctx.params
  const target = releaseTarget(namespace, name)
  if (!target.ok) return target.response
  const body = await req.json().catch(() => ({}))
  const keepHistory = body?.keepHistory === true
  // A project member too, in its projects' namespaces and acting as itself (helmWriteAs).
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE, { projects: true })
  if (!access.ok) return access.response
  const actor = await helmWriteAs(access, namespace)
  if (!actor.ok) return actor.response
  const known = await getHelmRevisionNumbers(access.input, namespace, name)
  if (!known.ok || !known.value) return readFailure(known.errorCode)
  if (!known.value.length) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const r = await startHelmUninstall(id, access.credential, namespace, name, keepHistory, actor.as)
  const auditBase = {
    action: 'delete' as const,
    category: 'k8s' as const,
    resourceType: 'kubernetesHelmRelease',
    resourceId: `${id}/${namespace}/${name}`,
    resourceName: name,
  }
  const details = { cluster: access.clusterName, namespace, operation: 'uninstall', keepHistory, ...(actor.as ? { actingAs: actor.as.user } : {}) }
  if (!r.ok) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.code } })
    return NextResponse.json({ error: r.code, message: r.error }, { status: r.status })
  }
  await audit({ ...auditBase, status: 'success', details: { ...details, operationId: r.value.id } })
  // The chart source goes with the release; a kept history can be rolled back to, so its source stays.
  if (!keepHistory) {
    await deleteReleaseSource(access.tenantId, id, namespace, name).catch(() => {
      console.error('[helm] the chart source of an uninstalled release could not be deleted')
    })
  }
  return NextResponse.json(r.value, { status: 202 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesHelmRelease' }, withPublicApiGuard("k8s-helm-uninstall", handlePost))
