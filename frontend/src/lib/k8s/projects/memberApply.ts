// What a project member's YAML apply (an import, an edit, the deployment
// form) is made as and held to. The member acts as itself in the cluster, as
// its kubectl console and its Helm writes do (relay/actAs): Kubernetes keeps it
// to its role in its namespaces. That needs the cluster's relay switch on and
// the write role in the namespace (k8s.manage and k8s.exec in its project, the
// pod terminal on); else the member only reads, and the refusal says why.

import type { KubernetesNamespaceScope } from '@/lib/rbac'
import { getPrincipal } from '@/lib/auth/principal'
import { actAsUser, writableNamespaces } from '../relay/actAs'
import type { MemberApply } from '../server/manifest'
import { allowedExposures, getMemberExposure } from './exposure'

export type MemberApplyRefusal = 'not_a_session' | 'impersonation_off' | 'no_rights' | 'too_many_namespaces' | 'bindings_failed' | 'member_read_only'

export type MemberApplyResult =
  | { ok: true; member: MemberApply; code?: undefined; status?: undefined }
  | { ok: false; code: MemberApplyRefusal; status: 403 | 502; member?: undefined }

type MemberScope = Extract<KubernetesNamespaceScope, { all: false }>

/** The identity and the limits of the caller's apply in the namespaces `scope` gives it k8s.manage in. */
export async function memberApplyOf(tenantId: string, clusterId: string, scope: MemberScope): Promise<MemberApplyResult> {
  const p = await getPrincipal()
  const principal = p.ok ? p.principal : null
  if (principal?.kind !== 'session' || !principal.userId || !principal.userEmail) return { ok: false, code: 'not_a_session', status: 403 }
  const who = await actAsUser(tenantId, clusterId, { id: principal.userId, email: principal.userEmail })
  if (!who.ok) return { ok: false, code: who.code, status: who.status }
  const writes = new Set(writableNamespaces(who.grants))
  const namespaces = new Set([...scope.namespaces].filter(ns => writes.has(ns)))
  if (namespaces.size === 0) return { ok: false, code: 'member_read_only', status: 403 }
  const readOnly = new Set([...scope.namespaces].filter(ns => !writes.has(ns)))
  const exposures = allowedExposures(await getMemberExposure(tenantId, clusterId))
  return { ok: true, member: { as: who.as, namespaces, readOnly, exposures } }
}
