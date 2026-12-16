// Where the projects of a cluster and their namespaces are kept. The database
// decides which namespaces a project holds; the label on each namespace only
// shows it in the cluster. A project's members are the RBAC assignments
// scoped `k8s_project` to its id: they go with the project.

import { prisma } from '@/lib/db/prisma'
import { K8S_CLUSTER_SCOPE, K8S_PROJECT_SCOPE } from '@/lib/rbac/k8sScopes'
import type { NamespaceQuota } from '../namespaces/spec'
import type { ProjectInput, ProjectSummary } from './spec'

type ProjectRow = {
  id: string
  name: string
  description: string | null
  quotaCpu: string | null
  quotaMemory: string | null
  quotaPods: number | null
  networkIsolation: boolean
  createdAt: Date
  namespaces: { namespace: string }[]
}

const SELECT = {
  id: true, name: true, description: true, quotaCpu: true, quotaMemory: true, quotaPods: true, networkIsolation: true, createdAt: true,
  namespaces: { select: { namespace: true }, orderBy: { namespace: 'asc' as const } },
} as const

export function quotaOfProject(p: { quotaCpu: string | null; quotaMemory: string | null; quotaPods: number | null }): NamespaceQuota | null {
  if (!p.quotaCpu && !p.quotaMemory && !p.quotaPods) return null
  return { cpu: p.quotaCpu, memory: p.quotaMemory, pods: p.quotaPods }
}

const quotaColumns = (q: NamespaceQuota | null) => ({ quotaCpu: q?.cpu ?? null, quotaMemory: q?.memory ?? null, quotaPods: q?.pods ?? null })

function summary(p: ProjectRow, members: Map<string, number> | null): ProjectSummary {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    quota: quotaOfProject(p),
    networkIsolation: p.networkIsolation,
    namespaces: p.namespaces.map(n => n.namespace),
    members: members ? (members.get(p.id) ?? 0) : null,
    createdAt: p.createdAt.toISOString(),
  }
}

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002'

/** How many assignments name each project, in the tenant. */
async function memberCounts(tenantId: string, ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map()
  const rows = await prisma.rbacUserRole.groupBy({
    by: ['scopeTarget'],
    where: { tenantId, scopeType: K8S_PROJECT_SCOPE, scopeTarget: { in: ids } },
    _count: { _all: true },
  })
  return new Map(rows.map(r => [r.scopeTarget as string, r._count._all]))
}

/** The projects of a cluster, all or only `only` (ids); member counts when `withMembers`. */
export async function listProjects(
  tenantId: string,
  clusterId: string,
  opts: { only?: string[]; withMembers?: boolean } = {},
): Promise<ProjectSummary[]> {
  const rows = await prisma.kubernetesProject.findMany({
    where: { tenantId, clusterId, ...(opts.only ? { id: { in: opts.only } } : {}) },
    select: SELECT,
    orderBy: { name: 'asc' },
  })
  const members = opts.withMembers ? await memberCounts(tenantId, rows.map(r => r.id)) : null
  return rows.map(r => summary(r, members))
}

/** One project of a cluster, or null. */
export async function getProject(tenantId: string, clusterId: string, projectId: string): Promise<ProjectSummary | null> {
  const row = await prisma.kubernetesProject.findFirst({ where: { id: projectId, tenantId, clusterId }, select: SELECT })
  return row ? summary(row, null) : null
}

/** The project a namespace of a cluster belongs to, or null. */
export async function projectOfNamespace(clusterId: string, namespace: string): Promise<{ id: string; name: string } | null> {
  const row = await prisma.kubernetesProjectNamespace.findUnique({
    where: { clusterId_namespace: { clusterId, namespace } },
    select: { project: { select: { id: true, name: true } } },
  })
  return row?.project ?? null
}

/** The project of a namespace with what its network needs: its namespaces and its isolation; null when in none. */
export async function projectNetworkOfNamespace(clusterId: string, namespace: string): Promise<{ id: string; name: string; networkIsolation: boolean; namespaces: string[] } | null> {
  const row = await prisma.kubernetesProjectNamespace.findUnique({
    where: { clusterId_namespace: { clusterId, namespace } },
    select: { project: { select: { id: true, name: true, networkIsolation: true, namespaces: { select: { namespace: true }, orderBy: { namespace: 'asc' as const } } } } },
  })
  if (!row) return null
  const p = row.project
  return { id: p.id, name: p.name, networkIsolation: p.networkIsolation, namespaces: p.namespaces.map(n => n.namespace) }
}

/** The namespaces of a cluster that a project holds: its members may write in them. */
export async function projectNamespaceNames(clusterId: string): Promise<Set<string>> {
  const rows: { namespace: string }[] = await prisma.kubernetesProjectNamespace.findMany({ where: { clusterId }, select: { namespace: true } })
  return new Set(rows.map(r => r.namespace))
}

/** Creates a project; `conflict` when the cluster already has one by that name. */
export async function createProject(
  tenantId: string,
  clusterId: string,
  input: ProjectInput,
  createdBy: string | null,
): Promise<{ ok: true; project: ProjectSummary } | { ok: false; error: 'conflict' }> {
  try {
    const row = await prisma.kubernetesProject.create({
      data: {
        tenantId, clusterId, name: input.name, description: input.description, ...quotaColumns(input.quota),
        networkIsolation: input.networkIsolation ?? true, createdBy,
      },
      select: SELECT,
    })
    return { ok: true, project: summary(row, null) }
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, error: 'conflict' }
    throw e
  }
}

/** Changes a project's name, description, quota and network isolation; the quota applies to the namespaces created afterwards. */
export async function updateProject(
  tenantId: string,
  clusterId: string,
  projectId: string,
  input: ProjectInput,
): Promise<{ ok: true; project: ProjectSummary; renamedFrom: string | null; isolationChanged: boolean } | { ok: false; error: 'not_found' | 'conflict' }> {
  const current = await prisma.kubernetesProject.findFirst({ where: { id: projectId, tenantId, clusterId }, select: { name: true, networkIsolation: true } })
  if (!current) return { ok: false, error: 'not_found' }
  try {
    const row = await prisma.kubernetesProject.update({
      where: { id: projectId },
      data: {
        name: input.name, description: input.description, ...quotaColumns(input.quota),
        ...(input.networkIsolation === undefined ? {} : { networkIsolation: input.networkIsolation }),
      },
      select: SELECT,
    })
    return {
      ok: true, project: summary(row, null), renamedFrom: current.name === input.name ? null : current.name,
      isolationChanged: row.networkIsolation !== current.networkIsolation,
    }
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, error: 'conflict' }
    throw e
  }
}

/**
 * Deletes a project with its assignments (roles and direct permissions scoped
 * to it): they would otherwise stand there, naming nothing. Its namespaces
 * stay in the cluster. Returns them, for their label to be removed.
 */
export async function deleteProject(tenantId: string, clusterId: string, projectId: string): Promise<{ namespaces: string[]; name: string; networkIsolation: boolean } | null> {
  const row = await prisma.kubernetesProject.findFirst({ where: { id: projectId, tenantId, clusterId }, select: SELECT })
  if (!row) return null
  const scoped = { tenantId, scopeType: K8S_PROJECT_SCOPE, scopeTarget: projectId }
  await prisma.$transaction([
    prisma.rbacUserRole.deleteMany({ where: scoped }),
    prisma.rbacUserPermission.deleteMany({ where: scoped }),
    prisma.kubernetesProject.delete({ where: { id: projectId } }),
  ])
  return { namespaces: row.namespaces.map(n => n.namespace), name: row.name, networkIsolation: row.networkIsolation }
}

/** Puts a namespace in a project; `conflict` when it is already in another one. */
export async function addProjectNamespace(projectId: string, clusterId: string, namespace: string): Promise<{ ok: true } | { ok: false; error: 'conflict' }> {
  const existing = await prisma.kubernetesProjectNamespace.findUnique({
    where: { clusterId_namespace: { clusterId, namespace } },
    select: { projectId: true },
  })
  if (existing) return existing.projectId === projectId ? { ok: true } : { ok: false, error: 'conflict' }
  try {
    await prisma.kubernetesProjectNamespace.create({ data: { projectId, clusterId, namespace } })
    return { ok: true }
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, error: 'conflict' }
    throw e
  }
}

/** Takes a namespace out of its project; false when it was in none of `projectId`. */
export async function removeProjectNamespace(projectId: string, clusterId: string, namespace: string): Promise<boolean> {
  const r = await prisma.kubernetesProjectNamespace.deleteMany({ where: { projectId, clusterId, namespace } })
  return r.count > 0
}

/** Forgets a deleted namespace, whatever project held it. */
export async function forgetNamespace(clusterId: string, namespace: string): Promise<void> {
  await prisma.kubernetesProjectNamespace.deleteMany({ where: { clusterId, namespace } })
}

/** Deletes the assignments naming a cluster (`k8s_cluster`) or one of its projects (`k8s_project`), as the cluster goes. */
export async function deleteClusterAssignments(tenantId: string, clusterId: string): Promise<void> {
  const projects = await prisma.kubernetesProject.findMany({ where: { tenantId, clusterId }, select: { id: true } })
  const targets = [
    { scopeType: K8S_CLUSTER_SCOPE, scopeTarget: clusterId },
    ...(projects.length ? [{ scopeType: K8S_PROJECT_SCOPE, scopeTarget: { in: projects.map(p => p.id) } }] : []),
  ]
  await prisma.$transaction([
    prisma.rbacUserRole.deleteMany({ where: { tenantId, OR: targets } }),
    prisma.rbacUserPermission.deleteMany({ where: { tenantId, OR: targets } }),
  ])
}

/** Every project of the tenant, with its cluster's name, by cluster then name. */
export async function listTenantProjects(tenantId: string): Promise<{ id: string; name: string; clusterId: string; clusterName: string; namespaces: number }[]> {
  const rows = await prisma.kubernetesProject.findMany({
    where: { tenantId },
    select: { id: true, name: true, clusterId: true, cluster: { select: { name: true } }, _count: { select: { namespaces: true } } },
    orderBy: [{ cluster: { name: 'asc' } }, { name: 'asc' }],
  })
  return rows.map(r => ({ id: r.id, name: r.name, clusterId: r.clusterId, clusterName: r.cluster.name, namespaces: r._count.namespaces }))
}
