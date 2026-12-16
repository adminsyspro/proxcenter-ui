export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { isProtectedNamespace, validNamespaceName } from '@/lib/k8s/namespaces/spec'
import { addProjectNamespace, removeProjectNamespace } from '@/lib/k8s/projects/repository'
import { holdToProjectPodSecurity, setProjectLabel } from '@/lib/k8s/server/namespaceOps'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { projectTarget, type ProjectCtx } from '../target'
import { clusterProjectsChanged } from '@/lib/k8s/userAccess/hooks'
import { resyncProject } from '@/lib/k8s/projects/network'

const STATUS_BY_ERROR: Record<string, number> = { forbidden: 403, not_found: 404, auth_failed: 502, unreachable: 502, config: 502 }

async function namespaceOf(req: Request): Promise<string | null> {
  const body = (await req.json().catch(() => null)) as { namespace?: unknown } | null
  return validNamespaceName(body?.namespace) ? body.namespace : null
}

/**
 * Puts an existing namespace in the project: its members reach it. Kubernetes'
 * own namespaces never go in a project, nor one already in another project
 * (409 `in_other_project`). The label is written first: a namespace the
 * cluster does not have is not recorded. With the project's isolation on, the
 * namespace is isolated at once and the others let it in (`networkErrors`:
 * the namespaces the cluster refused).
 */
async function handlePost(req: Request, ctx: ProjectCtx) {
  const t = await projectTarget(ctx)
  if ('response' in t) return t.response
  const namespace = await namespaceOf(req)
  if (!namespace) return NextResponse.json({ error: 'invalid_name' }, { status: 400 })
  if (isProtectedNamespace(namespace)) return NextResponse.json({ error: 'protected' }, { status: 409 })
  const auditBase = {
    action: 'update' as const, category: 'k8s' as const, resourceType: 'kubernetesProject', resourceId: t.project.id, resourceName: t.project.name,
  }
  const added = await addProjectNamespace(t.project.id, t.id, namespace)
  if (!added.ok) {
    await audit({ ...auditBase, status: 'failure', details: { cluster: t.clusterName, addNamespace: namespace, error: 'in_other_project' } })
    return NextResponse.json({ error: 'in_other_project' }, { status: 409 })
  }
  // Held to the project's Pod Security level first: without one, a member's
  // privileged pod would reach the node (and the whole cluster) from it.
  const held = await holdToProjectPodSecurity(t.input, namespace)
  const labelled = held.ok ? await setProjectLabel(t.input, namespace, t.project.name) : held
  if (!labelled.ok) {
    await removeProjectNamespace(t.project.id, t.id, namespace)
    await audit({ ...auditBase, status: 'failure', details: { cluster: t.clusterName, addNamespace: namespace, error: labelled.errorCode } })
    return NextResponse.json({ error: labelled.errorCode }, { status: STATUS_BY_ERROR[labelled.errorCode ?? ''] ?? 502 })
  }
  // The members' personal kubectl accesses reach the namespace too.
  await clusterProjectsChanged(t.id)
  const networkErrors = await resyncProject(t.tenantId, t.id, t.project.id, t.input, { membershipChanged: true })
  const raised = held.ok && held.value?.raised ? { podSecurityRaised: held.value.level } : {}
  await audit({ ...auditBase, status: 'success', details: { cluster: t.clusterName, addNamespace: namespace, ...raised, networkErrors } })
  return NextResponse.json({ added: namespace, networkErrors }, { status: 201 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesProject', resourceParam: 'projectId' }, handlePost)

/**
 * Takes a namespace out of the project: it stays in the cluster, its members
 * no longer reach it, and it loses the project's isolation and "same project"
 * rules while the others stop letting it in (`networkErrors`).
 */
async function handleDelete(req: Request, ctx: ProjectCtx) {
  const t = await projectTarget(ctx)
  if ('response' in t) return t.response
  const namespace = await namespaceOf(req)
  if (!namespace) return NextResponse.json({ error: 'invalid_name' }, { status: 400 })
  const removed = await removeProjectNamespace(t.project.id, t.id, namespace)
  if (!removed) return NextResponse.json({ error: 'not_in_project' }, { status: 404 })
  const unlabelled = await setProjectLabel(t.input, namespace, null)
  // The members' personal kubectl accesses lose the namespace at once.
  await clusterProjectsChanged(t.id)
  const networkErrors = await resyncProject(t.tenantId, t.id, t.project.id, t.input, { membershipChanged: true, removed: [namespace] })
  const labelError = unlabelled.ok || unlabelled.errorCode === 'not_found' ? null : unlabelled.errorCode ?? null
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesProject', resourceId: t.project.id, resourceName: t.project.name,
    status: 'success', details: { cluster: t.clusterName, removeNamespace: namespace, labelError, networkErrors },
  })
  return NextResponse.json({ removed: namespace, labelError, networkErrors })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesProject', resourceParam: 'projectId' }, handleDelete)
