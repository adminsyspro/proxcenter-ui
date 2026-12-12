import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { getProject } from '@/lib/k8s/projects/repository'
import type { ProjectSummary } from '@/lib/k8s/projects/spec'
import type { BuildKubeClientInput } from '@/lib/k8s/server/client'

export type ProjectCtx = { params: Promise<{ id: string; projectId: string }> }

export type ProjectTarget =
  | { response: Response }
  | { id: string; tenantId: string; clusterName: string; project: ProjectSummary; input: BuildKubeClientInput }

/** k8s.manage on the whole cluster, the tenant, the cluster and one of its projects: what changing a project needs. */
export async function projectTarget(ctx: ProjectCtx): Promise<ProjectTarget> {
  const { id, projectId } = await ctx.params
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (denied) return { response: denied }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { response: tenant.response as Response }
  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return { response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  const project = await getProject(tenant.tenantId, id, projectId)
  if (!project) return { response: NextResponse.json({ error: 'project_not_found' }, { status: 404 }) }
  const input = credToInput({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential })
  return { id, tenantId: tenant.tenantId, clusterName: cluster.row.name, project, input }
}
