// What a user's personal kubectl access may do in a cluster, from its
// ProxCenter rights. The access is a ServiceAccount of the user's own, bound
// to Kubernetes' built-in roles: nothing here is wider than what the same
// user already does from the ProxCenter UI.

import { createHash } from 'node:crypto'
import type { KubernetesNamespaceScope } from '@/lib/rbac'
import { byCodeUnit } from '@/lib/codeUnitOrder'

export type NamespaceRole = 'admin' | 'edit' | 'view'
export type ClusterRole = 'cluster-admin' | 'view'

export interface AccessGrants {
  /** The ClusterRole bound over the whole cluster, when the user's rights are cluster-wide. */
  cluster: ClusterRole | null
  /** The ClusterRole bound in each namespace of the user's projects. */
  namespaces: Record<string, NamespaceRole>
}

export interface AccessScopes {
  view: KubernetesNamespaceScope
  manage: KubernetesNamespaceScope
  exec: KubernetesNamespaceScope
  /** k8s.namespaces: the projects the user owns. */
  owner: KubernetesNamespaceScope
  /** The platform switch of the pod terminal. */
  podAccess: boolean
}

export const TTL_HOURS_MIN = 1
export const TTL_HOURS_MAX = 24
export const TTL_HOURS_DEFAULT = 8

/** A token lifetime an administrator may set, in whole hours. */
export const validTtlHours = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= TTL_HOURS_MIN && (v as number) <= TTL_HOURS_MAX

const covers = (s: KubernetesNamespaceScope, ns: string) => s.all || s.namespaces.has(ns)

/**
 * The bindings a user's rights give. Writing with kubectl is also opening a
 * shell in a pod (Kubernetes' `edit` role carries pods/exec): a write level
 * needs k8s.manage AND k8s.exec, and the platform's pod terminal switch on.
 * Anything less reads only. Over the whole cluster the write level is
 * cluster-admin, what k8s.manage already does there through the YAML import;
 * in a project it is `admin` for its owner, `edit` for a member.
 */
export function planGrants(s: AccessScopes): AccessGrants {
  const writesEverywhere = s.podAccess && s.manage.all && s.exec.all
  const cluster: ClusterRole | null = s.view.all ? (writesEverywhere ? 'cluster-admin' : 'view') : null
  const namespaces: Record<string, NamespaceRole> = {}
  if (cluster === 'cluster-admin') return { cluster, namespaces }
  const candidates = new Set<string>()
  for (const scope of [s.view, s.manage, s.exec, s.owner]) if (!scope.all) for (const ns of scope.namespaces) candidates.add(ns)
  for (const ns of [...candidates].sort(byCodeUnit)) {
    if (!covers(s.view, ns)) continue
    const writes = s.podAccess && covers(s.manage, ns) && covers(s.exec, ns)
    const role: NamespaceRole = writes ? (covers(s.owner, ns) ? 'admin' : 'edit') : 'view'
    // Reading is already given by the cluster-wide binding.
    if (role === 'view' && cluster === 'view') continue
    namespaces[ns] = role
  }
  return { cluster, namespaces }
}

/**
 * A ceiling an administrator of the cluster puts on one user's kubeconfig,
 * below what its rights give: `read` keeps only reading, `none` gives nothing.
 * It never adds anything, and leaves the user's rights in the UI alone.
 */
export type AccessLimit = 'read' | 'none'

export const validLimit = (v: unknown): v is AccessLimit => v === 'read' || v === 'none'

export function limitGrants(g: AccessGrants, limit: AccessLimit | null): AccessGrants {
  if (!limit) return g
  if (limit === 'none') return { cluster: null, namespaces: {} }
  const cluster: ClusterRole | null = g.cluster ? 'view' : null
  const namespaces: Record<string, NamespaceRole> = {}
  // Reading over the whole cluster already covers every namespace.
  if (!cluster) for (const ns of Object.keys(g.namespaces)) namespaces[ns] = 'view'
  return { cluster, namespaces }
}

/** Whether the grants give nothing at all: no access to hand out, or one to take back. */
export const grantsEmpty = (g: AccessGrants) => g.cluster === null && Object.keys(g.namespaces).length === 0

export function grantsEqual(a: AccessGrants, b: AccessGrants): boolean {
  if (a.cluster !== b.cluster) return false
  const ka = Object.keys(a.namespaces).sort(byCodeUnit)
  const kb = Object.keys(b.namespaces).sort(byCodeUnit)
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a.namespaces[k] === b.namespaces[k])
}

/** Grants read back from the database: anything unexpected reads as nothing. */
export function readGrants(raw: unknown): AccessGrants {
  const r = (raw ?? {}) as { cluster?: unknown; namespaces?: unknown }
  const cluster = r.cluster === 'cluster-admin' || r.cluster === 'view' ? r.cluster : null
  const namespaces: Record<string, NamespaceRole> = {}
  if (r.namespaces && typeof r.namespaces === 'object') {
    for (const [ns, role] of Object.entries(r.namespaces as Record<string, unknown>)) {
      if (role === 'admin' || role === 'edit' || role === 'view') namespaces[ns] = role
    }
  }
  return { cluster, namespaces }
}

/** The ServiceAccount of a user: stable, a valid name and label value, without the user's id in clear. */
export function serviceAccountName(userId: string): string {
  return `pxc-${createHash('sha256').update(userId).digest('hex').slice(0, 20)}`
}
