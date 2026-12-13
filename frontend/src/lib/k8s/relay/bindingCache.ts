// The bindings ProxCenter's groups need in a cluster, written on demand and
// remembered a while per process: the kubectl relay and the UI's own calls
// made as a project member (console, Helm) share them.

import { getClusterWithCredential } from '../repository'
import { credToInput } from '../orchestrator'
import { ensureClusterBindings, ensureNamespaceBinding } from '../server/relayBindings'
import type { AccessGrants } from '../userAccess/plan'

/** How long a binding made sure of is not checked again, per process. */
const BINDING_CACHE_MS = 10 * 60_000

/** Bindings made sure of, by cluster: "cluster" or "<namespace>|<role>" → until when. */
const ensured = new Map<string, Map<string, number>>()

export function _resetBindingCache() { ensured.clear() }

function fresh(clusterId: string, key: string, now: number): boolean {
  const until = ensured.get(clusterId)?.get(key)
  return until !== undefined && until > now
}

function remember(clusterId: string, key: string, now: number) {
  let m = ensured.get(clusterId)
  if (!m) { m = new Map(); ensured.set(clusterId, m) }
  m.set(key, now + BINDING_CACHE_MS)
}

/** Forgets what was made sure of in a cluster: its relay was turned off or on again. */
export function forgetClusterBindings(clusterId: string) { ensured.delete(clusterId) }

/** The bindings the grants' groups need, written when this process has not seen them lately. */
export async function ensureBindings(tenantId: string, clusterId: string, grants: AccessGrants): Promise<boolean> {
  const now = Date.now()
  const missing: string[] = []
  if (grants.cluster && !fresh(clusterId, 'cluster', now)) missing.push('cluster')
  for (const [ns, role] of Object.entries(grants.namespaces)) if (!fresh(clusterId, `${ns}|${role}`, now)) missing.push(`${ns}|${role}`)
  if (missing.length === 0) return true
  const found = await getClusterWithCredential(tenantId, clusterId)
  if (!found) return false
  const input = credToInput({ clusterId, credentialVersion: found.row.credentialVersion, cred: found.credential })
  for (const key of missing) {
    if (key === 'cluster') {
      const r = await ensureClusterBindings(input)
      if (!r.ok) return false
    } else {
      const [ns, role] = key.split('|') as [string, 'admin' | 'edit' | 'view']
      const r = await ensureNamespaceBinding(input, ns, role)
      // A namespace that does not exist: nothing to reach there, nothing to remember.
      if (!r.ok) return false
      if (!r.value) continue
    }
    remember(clusterId, key, now)
  }
  return true
}

