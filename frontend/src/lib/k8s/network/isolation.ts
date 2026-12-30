// A project's network isolation: in each of its namespaces, one NetworkPolicy
// that ProxCenter writes and that lets in only the project's own namespaces
// and the cluster's system ones (see system.ts). Inbound only: what the
// project's pods send is never filtered. The namespaces are named one by one
// through `kubernetes.io/metadata.name`, a label the API server sets and
// nobody can change: a namespace labelled like the project is not let in.
// Pure: the policy to write, and how the one found differs from it.

import { MANAGED_BY, POLICY_LABEL } from '../traffic/policies'
import { PROJECT_LABEL } from '../namespaces/spec'

/** Its name (rule 8 of the Kyverno catalog keeps anyone else from changing or removing it). */
export const ISOLATION_POLICY_NAME = 'proxcenter-project-isolation'
/** The label the API server puts on every namespace, its name. */
export const NAMESPACE_NAME_LABEL = 'kubernetes.io/metadata.name'

/** What lets a namespace's traffic in: the project's namespaces and the system ones, sorted, once each. */
export function isolationSources(projectNamespaces: readonly string[], system: readonly string[]): string[] {
  return [...new Set([...projectNamespaces, ...system])].sort((a, b) => a.localeCompare(b))
}

/** A peer naming namespaces one by one. */
export const namespacesPeer = (names: readonly string[]) => ({
  namespaceSelector: { matchExpressions: [{ key: NAMESPACE_NAME_LABEL, operator: 'In', values: [...names] }] },
})

/** The isolation policy of one namespace of a project, as the API takes it. */
export function isolationPolicy(namespace: string, project: string, sources: readonly string[]): Record<string, any> {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: ISOLATION_POLICY_NAME,
      namespace,
      labels: { [POLICY_LABEL]: MANAGED_BY, [PROJECT_LABEL]: project },
    },
    spec: {
      podSelector: {},
      policyTypes: ['Ingress'],
      ingress: [{ from: [namespacesPeer(sources)] }],
    },
  }
}

/** How the policy found stands to the one ProxCenter would write. */
export type IsolationDrift = 'ok' | 'missing' | 'changed' | 'foreign'

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const x = new Set(a)
  const y = new Set(b)
  return x.size === y.size && [...y].every(v => x.has(v))
}

/** A label selector that selects everything: absent, `{}`, or with empty lists. */
function emptySelector(v: any): boolean {
  if (v === undefined || v === null) return true
  if (typeof v !== 'object') return false
  return Object.keys(v.matchLabels ?? {}).length === 0 && (v.matchExpressions ?? []).length === 0
}

/** The names of a peer that names namespaces one by one and nothing else; null for any other peer. */
function namedNamespaces(peer: any): string[] | null {
  if (!peer || typeof peer !== 'object' || peer.ipBlock || (peer.podSelector ?? null) !== null) return null
  const sel = peer.namespaceSelector
  if (!sel || Object.keys(sel.matchLabels ?? {}).length > 0 || !Array.isArray(sel.matchExpressions) || sel.matchExpressions.length !== 1) return null
  const e = sel.matchExpressions[0]
  if (e?.key !== NAMESPACE_NAME_LABEL || e?.operator !== 'In' || !Array.isArray(e.values)) return null
  return e.values.filter((v: unknown): v is string => typeof v === 'string')
}

/**
 * Whether a namespace's isolation policy (the object read from the cluster,
 * null when absent) still is the one ProxCenter writes for these sources: not
 * ours (`foreign`: a policy of that name someone else wrote, never touched),
 * gone, or changed (other sources, pods, ports or directions).
 */
export function isolationDrift(found: any, sources: readonly string[]): IsolationDrift {
  if (!found) return 'missing'
  if (found?.metadata?.labels?.[POLICY_LABEL] !== MANAGED_BY) return 'foreign'
  const spec = found.spec ?? {}
  const types = Array.isArray(spec.policyTypes) ? spec.policyTypes : []
  const rules = Array.isArray(spec.ingress) ? spec.ingress : []
  if (!emptySelector(spec.podSelector) || types.length !== 1 || types[0] !== 'Ingress' || (spec.egress?.length ?? 0) > 0 || rules.length !== 1) return 'changed'
  const rule = rules[0]
  const peers = rule?.from ?? rule?._from
  if ((rule?.ports?.length ?? 0) > 0 || !Array.isArray(peers) || peers.length !== 1) return 'changed'
  const names = namedNamespaces(peers[0])
  return names && sameSet(names, sources) ? 'ok' : 'changed'
}
