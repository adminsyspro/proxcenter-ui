export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { helmWriteAs, requireHelmCluster, releaseTarget, readFailure } from '@/lib/k8s/helm/routeAccess'
import { getHelmRevisionNumbers } from '@/lib/k8s/server/helm'
import { startHelmRollback } from '@/lib/k8s/helm/actions'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string; namespace: string; name: string }> }

/** Starts `helm rollback` to a revision, in the orchestrator; 202 with the operation to follow. */
async function handlePost(req: Request, ctx: Ctx) {
  const { id, namespace, name } = await ctx.params
  const target = releaseTarget(namespace, name)
  if (!target.ok) return target.response
  const body = await req.json().catch(() => null)
  const revision = body?.revision
  if (!Number.isInteger(revision) || revision < 1) return NextResponse.json({ error: 'invalid_revision' }, { status: 400 })
  // A project member too, in its projects' namespaces and acting as itself (helmWriteAs).
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE, { projects: true })
  if (!access.ok) return access.response
  const actor = await helmWriteAs(access, namespace)
  if (!actor.ok) return actor.response
  // The target is checked here, so a wrong one is refused at once and never audited as started.
  const known = await getHelmRevisionNumbers(access.input, namespace, name)
  if (!known.ok || !known.value) return readFailure(known.errorCode)
  if (!known.value.includes(revision)) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const r = await startHelmRollback(id, access.credential, namespace, name, revision, actor.as)
  const auditBase = {
    action: 'update' as const,
    category: 'k8s' as const,
    resourceType: 'kubernetesHelmRelease',
    resourceId: `${id}/${namespace}/${name}`,
    resourceName: name,
  }
  const details = { cluster: access.clusterName, namespace, operation: 'rollback', revision, ...(actor.as ? { actingAs: actor.as.user } : {}) }
  if (!r.ok) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.code } })
    return NextResponse.json({ error: r.code, message: r.error }, { status: r.status })
  }
  await audit({ ...auditBase, status: 'success', details: { ...details, operationId: r.value.id } })
  return NextResponse.json(r.value, { status: 202 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesHelmRelease' }, withPublicApiGuard("k8s-helm-rollback", handlePost))
