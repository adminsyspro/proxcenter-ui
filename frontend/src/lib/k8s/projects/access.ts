// What a caller may do on one cluster, for the explorer: everything (a grant
// on the whole cluster, `all`), or, as a project member, the namespaces of its
// projects per permission.

import { kubernetesNamespaceScope, PERMISSIONS, type KubernetesNamespaceScope } from '@/lib/rbac'
import type { Principal } from '@/lib/auth/principal'
import { byCodeUnit } from '@/lib/codeUnitOrder'
import { grantsEmpty } from '../userAccess/plan'
import { rightsGrants } from '../userAccess/service'
import { impersonationEnabled, writableNamespaces } from '../relay/actAs'

export interface ProjectAccess {
  /** The caller views the whole cluster; the lists below are then null. */
  all: boolean
  /** Namespaces it views, manages (deploy, edit, delete) and opens shells in. */
  view: string[] | null
  manage: string[] | null
  exec: string[] | null
  /** Projects in which it creates and deletes namespaces. */
  namespaceProjects: string[] | null
  /**
   * What it does acting as itself in the cluster (see relay/actAs): the
   * kubectl console, and its writes in these namespaces (`helmWrite`: Helm,
   * and the YAML it applies, the deployment form included). Null with
   * k8s.manage on the whole cluster, where ProxCenter's own credential acts.
   */
  asSelf: { console: boolean; helmWrite: string[] } | null
}

const names = (s: KubernetesNamespaceScope) => (s.all ? null : [...s.namespaces].sort(byCodeUnit))

const NOTHING_AS_SELF = { console: false, helmWrite: [] as string[] }

async function asSelf(principal: Principal, clusterId: string): Promise<ProjectAccess['asSelf']> {
  if (principal.kind !== 'session' || !principal.userId || !principal.userEmail) return NOTHING_AS_SELF
  if (!(await impersonationEnabled(principal.tenantId, clusterId))) return NOTHING_AS_SELF
  const grants = await rightsGrants(principal.userId, principal.tenantId, clusterId)
  return grantsEmpty(grants) ? NOTHING_AS_SELF : { console: true, helmWrite: writableNamespaces(grants) }
}

export async function projectAccess(principal: Principal, clusterId: string, view: KubernetesNamespaceScope): Promise<ProjectAccess> {
  const manage = await kubernetesNamespaceScope(principal, PERMISSIONS.K8S_MANAGE, clusterId)
  const self = manage.all ? null : await asSelf(principal, clusterId)
  if (view.all) return { all: true, view: null, manage: null, exec: null, namespaceProjects: null, asSelf: self }
  const [exec, owner] = await Promise.all([
    kubernetesNamespaceScope(principal, PERMISSIONS.K8S_EXEC, clusterId),
    kubernetesNamespaceScope(principal, PERMISSIONS.K8S_NAMESPACES, clusterId),
  ])
  return {
    all: false,
    view: names(view),
    manage: names(manage) ?? [],
    exec: names(exec) ?? [],
    namespaceProjects: owner.all ? [] : owner.projects.map(p => p.id),
    asSelf: self,
  }
}
