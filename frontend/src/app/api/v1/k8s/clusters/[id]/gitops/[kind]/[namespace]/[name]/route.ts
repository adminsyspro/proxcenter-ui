export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { getGitOpsObject, runGitOpsAction } from '@/lib/k8s/server/gitops'
import { isGitOpsAction, isGitOpsKind, isNamespaceName, isObjectName, type GitOpsKind } from '@/lib/k8s/gitops/model'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Params = { id: string; kind: string; namespace: string; name: string }
type Ctx = { params: Promise<Params> }

const ACTION_STATUS: Record<string, number> = { not_allowed: 409, busy: 409, conflict: 409 }

function target(p: Params): { ok: true; kind: GitOpsKind; response?: undefined } | { ok: false; response: Response; kind?: undefined } {
  if (!isGitOpsKind(p.kind) || !isNamespaceName(p.namespace) || !isObjectName(p.name)) {
    return { ok: false, response: NextResponse.json({ error: 'invalid_target' }, { status: 400 }) }
  }
  return { ok: true, kind: p.kind }
}

/** One Argo CD or Flux object: conditions, managed resources, history. */
async function handleGet(_req: Request, ctx: Ctx) {
  const p = await ctx.params
  const t = target(p)
  if (!t.ok) return t.response
  const access = await requireHelmCluster(p.id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const r = await getGitOpsObject(access.input, t.kind, p.namespace, p.name)
  if (!r.ok || !r.value) return readFailure(r.errorCode)
  return NextResponse.json(r.value)
}

/** Sync, suspend or resume: the controller does the work, this only asks it. */
async function handlePost(req: Request, ctx: Ctx) {
  const p = await ctx.params
  const t = target(p)
  if (!t.ok) return t.response
  const body = await req.json().catch(() => null)
  const action = body?.action
  if (!isGitOpsAction(action)) return NextResponse.json({ error: 'invalid_action' }, { status: 400 })
  const access = await requireHelmCluster(p.id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response

  const r = await runGitOpsAction(access.input, t.kind, p.namespace, p.name, action)
  const auditBase = {
    action: 'update' as const,
    category: 'k8s' as const,
    resourceType: 'kubernetesGitOps',
    resourceId: `${p.id}/${p.namespace}/${t.kind}/${p.name}`,
    resourceName: p.name,
  }
  const details = { cluster: access.clusterName, kind: t.kind, namespace: p.namespace, operation: action }
  if (!r.ok) {
    // A target that does not exist is never audited as an attempt on it.
    if (r.errorCode !== 'not_found') await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.errorCode } })
    if (r.errorCode && ACTION_STATUS[r.errorCode]) return NextResponse.json({ error: r.errorCode }, { status: ACTION_STATUS[r.errorCode] })
    return readFailure(r.errorCode)
  }
  await audit({ ...auditBase, status: 'success', details })
  return NextResponse.json(r.value ?? {}, { status: 200 })
}

export const GET = withPublicApiGuard("k8s-gitops-object", handleGet)
export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesGitOps' }, withPublicApiGuard("k8s-gitops-action", handlePost))
