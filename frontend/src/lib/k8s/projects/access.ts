// What a caller may do on one cluster, for the explorer: everything (a grant
// on the whole cluster, `all`), or, as a project member, the namespaces of its
// projects per permission.

import { kubernetesNamespaceScope, PERMISSIONS, type KubernetesNamespaceScope } from '@/lib/rbac'
import type { Principal } from '@/lib/auth/principal'
import { byCodeUnit } from '@/lib/codeUnitOrder'

export interface ProjectAccess {
  /** The caller views the whole cluster; the lists below are then null. */
  all: boolean
  /** Namespaces it views, manages (deploy, edit, delete) and opens shells in. */
  view: string[] | null
  manage: string[] | null
  exec: string[] | null
  /** Projects in which it creates and deletes namespaces. */
  namespaceProjects: string[] | null
}

const names = (s: KubernetesNamespaceScope) => (s.all ? null : [...s.namespaces].sort(byCodeUnit))

export async function projectAccess(principal: Principal, clusterId: string, view: KubernetesNamespaceScope): Promise<ProjectAccess> {
  if (view.all) return { all: true, view: null, manage: null, exec: null, namespaceProjects: null }
  const [manage, exec, owner] = await Promise.all([
    kubernetesNamespaceScope(principal, PERMISSIONS.K8S_MANAGE, clusterId),
    kubernetesNamespaceScope(principal, PERMISSIONS.K8S_EXEC, clusterId),
    kubernetesNamespaceScope(principal, PERMISSIONS.K8S_NAMESPACES, clusterId),
  ])
  return {
    all: false,
    view: names(view),
    manage: names(manage) ?? [],
    exec: names(exec) ?? [],
    namespaceProjects: owner.all ? [] : owner.projects.map(p => p.id),
  }
}
