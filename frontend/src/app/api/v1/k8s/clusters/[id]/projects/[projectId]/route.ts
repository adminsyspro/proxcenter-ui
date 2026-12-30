export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { parseProjectInput } from '@/lib/k8s/projects/spec'
import { deleteProject, updateProject } from '@/lib/k8s/projects/repository'
import { setProjectLabel } from '@/lib/k8s/server/namespaceOps'
import type { BuildKubeClientInput } from '@/lib/k8s/server/client'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { projectTarget, type ProjectCtx } from './target'
import { clusterProjectsChanged } from '@/lib/k8s/userAccess/hooks'
import { syncProjectNetwork } from '@/lib/k8s/server/networkIsolation'
import { resyncProject } from '@/lib/k8s/projects/network'

/** Writes (or removes) the project label on each namespace; the ones the cluster refused. */
async function relabel(input: BuildKubeClientInput, namespaces: string[], project: string | null): Promise<string[]> {
  const results = await Promise.all(namespaces.map(async ns => ({ ns, r: await setProjectLabel(input, ns, project) })))
  return results.filter(x => !x.r.ok && x.r.errorCode !== 'not_found').map(x => x.ns)
}

/**
 * Changes a project's name, description, quota and network isolation. The
 * quota applies to the namespaces created afterwards; a new name is written on
 * its namespaces' label (`labelErrors`: the ones the cluster refused). The
 * isolation, switched on or off (or renamed), is written to or removed from
 * each of its namespaces at once (`networkErrors`: the ones the cluster refused).
 */
async function handlePatch(req: Request, ctx: ProjectCtx) {
  const t = await projectTarget(ctx)
  if ('response' in t) return t.response
  const parsed = parseProjectInput(await req.json().catch(() => null))
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const r = await updateProject(t.tenantId, t.id, t.project.id, parsed.value)
  const auditBase = { action: 'update' as const, category: 'k8s' as const, resourceType: 'kubernetesProject', resourceId: t.project.id, resourceName: parsed.value.name }
  const details = { cluster: t.clusterName, quota: parsed.value.quota, previousName: t.project.name, networkIsolation: parsed.value.networkIsolation ?? t.project.networkIsolation }
  if ('error' in r) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.error } })
    return NextResponse.json({ error: r.error }, { status: r.error === 'conflict' ? 409 : 404 })
  }
  const labelErrors = r.renamedFrom ? await relabel(t.input, r.project.namespaces, r.project.name) : []
  const resync = r.isolationChanged || (!!r.renamedFrom && r.project.networkIsolation)
  const networkErrors = resync ? await resyncProject(t.tenantId, t.id, t.project.id, t.input, { force: true }) : []
  await audit({ ...auditBase, status: 'success', details: { ...details, labelErrors, networkErrors } })
  return NextResponse.json({ project: r.project, labelErrors, networkErrors })
}

export const PATCH = withAudit({ category: 'k8s', resourceType: 'kubernetesProject', resourceParam: 'projectId' }, handlePatch)

/**
 * Deletes a project and its members' assignments. Its namespaces stay in the
 * cluster, without the project label (`labelErrors`: the ones the cluster
 * refused) and without the isolation or "same project" rules ProxCenter wrote
 * for the project (`networkErrors`).
 */
async function handleDelete(_req: Request, ctx: ProjectCtx) {
  const t = await projectTarget(ctx)
  if ('response' in t) return t.response
  const removed = await deleteProject(t.tenantId, t.id, t.project.id)
  if (!removed) return NextResponse.json({ error: 'project_not_found' }, { status: 404 })
  const labelErrors = await relabel(t.input, removed.namespaces, null)
  const { errors: networkErrors } = await syncProjectNetwork(t.input, { name: removed.name, namespaces: [], networkIsolation: false }, { removed: removed.namespaces })
  // Its members' personal kubectl accesses lose the project's namespaces.
  await clusterProjectsChanged(t.id)
  await audit({
    action: 'delete', category: 'k8s', resourceType: 'kubernetesProject', resourceId: t.project.id, resourceName: removed.name,
    status: 'success', details: { cluster: t.clusterName, namespaces: removed.namespaces, labelErrors, networkErrors },
  })
  return NextResponse.json({ deleted: true, labelErrors, networkErrors })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesProject', resourceParam: 'projectId' }, handleDelete)
