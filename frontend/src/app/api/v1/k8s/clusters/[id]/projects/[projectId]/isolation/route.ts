// /api/v1/k8s/clusters/[id]/projects/[projectId]/isolation
// POST writes a project's isolation again in each of its namespaces: after a
// drift (the policy changed or removed in the cluster, which nothing stops
// without Kyverno). The administrator of the cluster, or an owner of the
// project; it only restores what the project's setting says.
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { requireK8sNamespaceScope } from '@/lib/k8s/namespaceScope'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { getProject } from '@/lib/k8s/projects/repository'
import { resyncProject } from '@/lib/k8s/projects/network'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import type { ProjectCtx } from '../target'

async function handlePost(_req: Request, ctx: ProjectCtx) {
  const { id, projectId } = await ctx.params
  // k8s.manage on the whole cluster, or k8s.namespaces in this project (its owners).
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (denied) {
    if (denied.status !== 403) return denied
    const owner = await requireK8sNamespaceScope(PERMISSIONS.K8S_NAMESPACES, id)
    if (owner.response || (!owner.scope.all && !owner.scope.projects.some(p => p.id === projectId))) return denied
  }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  const project = await getProject(tenant.tenantId, id, projectId)
  if (!project) return NextResponse.json({ error: 'project_not_found' }, { status: 404 })
  if (!project.networkIsolation) return NextResponse.json({ error: 'isolation_off' }, { status: 409 })
  const input = credToInput({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential })
  const networkErrors = await resyncProject(tenant.tenantId, id, projectId, input, { force: true })
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesProject', resourceId: projectId, resourceName: project.name,
    status: networkErrors.length ? 'failure' : 'success', details: { cluster: cluster.row.name, reapplyIsolation: project.namespaces, networkErrors },
  })
  return NextResponse.json({ reapplied: project.namespaces, networkErrors }, { status: networkErrors.length ? 502 : 200 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesProject', resourceParam: 'projectId' }, handlePost)
