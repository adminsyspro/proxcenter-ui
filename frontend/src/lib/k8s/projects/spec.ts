// A Kubernetes project: namespaces of one cluster handed to a team, with the
// quota written on each namespace created in it. Shared by the routes (which
// check) and the dialogs (which tell early).

import { PROJECT_LABEL, readQuota, validNamespaceName, type NamespaceQuota, type PodSecurityLevel } from '../namespaces/spec'

export { PROJECT_LABEL }

export interface ProjectInput {
  name: string
  description: string | null
  quota: NamespaceQuota | null
  /** Network isolation of its namespaces; undefined keeps it as it is (a new project: on). */
  networkIsolation?: boolean
}

export interface ProjectSummary {
  id: string
  name: string
  description: string | null
  quota: NamespaceQuota | null
  /** Its namespaces let in only one another, kube-system and the ingress and monitoring namespaces. */
  networkIsolation: boolean
  namespaces: string[]
  /** Assignments scoped to the project; null when the caller may not count them. */
  members: number | null
  createdAt: string
}

export type ProjectSpecError = 'invalid_name' | 'invalid_description' | 'invalid_quota' | 'invalid_network_isolation'

export const MAX_PROJECT_DESCRIPTION = 500

/**
 * The Pod Security levels a project owner may give a namespace. Its pods run
 * with the cluster credential ProxCenter holds, so the level is what keeps
 * them off the nodes: never privileged.
 */
export const PROJECT_POD_SECURITY: readonly PodSecurityLevel[] = ['baseline', 'restricted']
export const DEFAULT_PROJECT_POD_SECURITY: PodSecurityLevel = 'baseline'

/** A project from a request body: a name that is a valid label value and DNS label, an optional description, quota and network isolation. */
export function parseProjectInput(body: unknown): { ok: true; value: ProjectInput } | { ok: false; error: ProjectSpecError } {
  const b = (body ?? {}) as Record<string, unknown>
  if (!validNamespaceName(b.name)) return { ok: false, error: 'invalid_name' }
  const raw = b.description
  if (raw !== undefined && raw !== null && (typeof raw !== 'string' || raw.length > MAX_PROJECT_DESCRIPTION)) {
    return { ok: false, error: 'invalid_description' }
  }
  const description = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
  const quota = readQuota(b.quota)
  if (quota === undefined) return { ok: false, error: 'invalid_quota' }
  const iso = b.networkIsolation
  if (iso !== undefined && typeof iso !== 'boolean') return { ok: false, error: 'invalid_network_isolation' }
  return { ok: true, value: { name: b.name, description, quota, ...(typeof iso === 'boolean' ? { networkIsolation: iso } : {}) } }
}
