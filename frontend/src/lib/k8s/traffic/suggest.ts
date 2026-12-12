// An ingress NetworkPolicy for one workload, written from the traffic seen
// towards it: each source that reached it (Hubble's forwarded flows, Istio's
// requests and connections) is allowed on the ports it used, and nothing else.
// Pairs that were blocked are never allowed. What a Kubernetes NetworkPolicy
// cannot name (the node itself, the API server, a bare pod, a client without
// a sidecar) is listed apart rather than guessed. Pure: no I/O.

import type { TrafficEdge, TrafficNode, TrafficReport } from './model'
import { MANAGED_BY, POLICY_LABEL } from './policies'

export { MANAGED_BY, POLICY_LABEL } from './policies'
const NAMESPACE_LABEL = 'kubernetes.io/metadata.name'
const L4 = new Set(['TCP', 'UDP', 'SCTP'])

export type Selector = Record<string, string>

export interface AllowedSource {
  id: string
  name: string
  namespace?: string
  /** "TCP/6379"; empty when only Istio saw the pair (it does not say the port): every port is allowed. */
  ports: string[]
}

export type SkipReason = 'identity' | 'noSelector' | 'unmeshed' | 'names' | 'icmp'

export interface SkippedSource {
  id: string
  name: string
  reason: SkipReason
}

export interface PolicySuggestion {
  /** Sources seen but left out on request: their traffic is refused once the policy applies. */
  excluded: AllowedSource[]
  namespace: string
  workload: string
  name: string
  policy: Record<string, unknown>
  allowed: AllowedSource[]
  skipped: SkippedSource[]
  /** The traffic the policy rests on: Hubble's span (Unix ms) and Istio's window. */
  since?: number
  until?: number
  window?: string
}

export type SuggestError = 'not_found' | 'no_selector' | 'system_workload'

/** "pxc-<workload>-ingress", cut to a valid object name. */
export function policyNameFor(workload: string): string {
  const base = `pxc-${workload}`.slice(0, 63 - '-ingress'.length).replace(/[^a-z0-9-]/g, '-')
  let end = base.length
  while (end > 0 && base[end - 1] === '-') end -= 1
  return `${base.slice(0, end)}-ingress`
}

/** The ports of a pair that let traffic through, as NetworkPolicy port entries. */
function openPorts(e: TrafficEdge): { protocol: string; port: number }[] {
  return e.ports.filter(p => p.flows > p.dropped && p.port && L4.has(p.protocol)).map(p => ({ protocol: p.protocol, port: p.port! }))
}

/**
 * Whether traffic got through: Hubble's verdict when it saw the pair (a source's sidecar counts the connections it
 * tried, even those the destination's policy refused), else Istio's measures.
 */
function passed(e: TrafficEdge): boolean {
  if (e.flows > 0) return e.flows > e.dropped
  return e.mesh ? e.mesh.requests + e.mesh.connections > 0 : false
}

function cidrOf(address: string): string | null {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return `${address}/32`
  if (/^[0-9a-f:]+$/i.test(address) && address.includes(':')) return `${address}/128`
  return null
}

type Peer = { peers: Record<string, unknown>[] } | { skip: SkipReason }

/** The NetworkPolicy peers standing for a source, or why it cannot be named. */
function peersOf(src: TrafficNode, edge: TrafficEdge, namespace: string, selectors: Map<string, Selector>): Peer {
  if (src.kind === 'world') {
    const blocks = edge.remotes.map(cidrOf).filter((c): c is string => c !== null)
    return blocks.length ? { peers: blocks.map(cidr => ({ ipBlock: { cidr } })) } : { skip: 'names' }
  }
  if (src.kind === 'identity') return { skip: src.identity === 'unmeshed' ? 'unmeshed' : 'identity' }
  const selector = src.namespace ? selectors.get(`${src.namespace}/${src.name}`) : undefined
  if (src.kind !== 'workload' || !selector || !src.namespace) return { skip: 'noSelector' }
  const peer: Record<string, unknown> = { podSelector: { matchLabels: selector } }
  if (src.namespace !== namespace) peer.namespaceSelector = { matchLabels: { [NAMESPACE_LABEL]: src.namespace } }
  return { peers: [peer] }
}

/** One ingress rule from a source: its peers, on the ports seen (all ports when only Istio saw it). */
function ruleFor(edge: TrafficEdge, peers: Record<string, unknown>[]): { rule: Record<string, unknown>; ports: string[] } | null {
  const ports = openPorts(edge)
  const icmpOnly = !ports.length && edge.flows > edge.dropped && edge.ports.every(p => !L4.has(p.protocol))
  if (icmpOnly && !edge.mesh) return null
  return {
    rule: { from: peers, ...(ports.length ? { ports } : {}) },
    ports: ports.map(p => `${p.protocol}/${p.port}`),
  }
}

/** Each source of the workload's traffic: a rule and an allowed source, an excluded one, or why it is skipped. */
function sourcesOf(edges: TrafficEdge[], byId: Map<string, TrafficNode>, namespace: string, selectors: Map<string, Selector>, exclude: ReadonlySet<string>) {
  const allowed: AllowedSource[] = []
  const excluded: AllowedSource[] = []
  const skipped: SkippedSource[] = []
  const ingress: Record<string, unknown>[] = []
  for (const edge of edges) {
    const src = byId.get(edge.source)
    if (!src) continue
    const p = peersOf(src, edge, namespace, selectors)
    const r = 'skip' in p ? null : ruleFor(edge, p.peers)
    if ('skip' in p || !r) {
      skipped.push({ id: src.id, name: src.name, reason: 'skip' in p ? p.skip : 'icmp' })
      continue
    }
    const source = { id: src.id, name: src.name, ...(src.namespace ? { namespace: src.namespace } : {}), ports: r.ports }
    if (exclude.has(src.id)) excluded.push(source)
    else {
      ingress.push(r.rule)
      allowed.push(source)
    }
  }
  return { allowed, excluded, skipped, ingress }
}

/**
 * The ingress policy of the workload `namespace/workload` from `report` (built for its namespace, every source
 * included), the pod selectors of the workloads by "namespace/name". Sources whose node id is in `exclude` are
 * left out (a source seen that should not be allowed).
 */
export function suggestPolicy(
  report: TrafficReport, namespace: string, workload: string, selectors: Map<string, Selector>, exclude: ReadonlySet<string> = new Set(),
): { ok: true; value: PolicySuggestion; error?: undefined } | { ok: false; error: SuggestError; value?: undefined } {
  const target = report.nodes.find(n => n.kind === 'workload' && n.namespace === namespace && n.name === workload)
  if (!target) return { ok: false, error: 'not_found' }
  // The cluster's own plumbing (DNS, Istio's control plane) serves every pod: a policy built from a few
  // minutes of traffic would cut whatever did not call it then, the whole cluster's DNS included.
  if (target.system) return { ok: false, error: 'system_workload' }
  const podSelector = selectors.get(`${namespace}/${workload}`)
  if (!podSelector) return { ok: false, error: 'no_selector' }
  const byId = new Map(report.nodes.map(n => [n.id, n]))
  const { allowed, excluded, skipped, ingress } = sourcesOf(report.edges.filter(e => e.target === target.id && passed(e)), byId, namespace, selectors, exclude)
  const name = policyNameFor(workload)
  const span = report.since && report.until ? `${new Date(report.since).toISOString()} / ${new Date(report.until).toISOString()}` : ''
  const policy = {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name,
      namespace,
      labels: { [POLICY_LABEL]: MANAGED_BY },
      annotations: {
        'proxcenter.io/observed': [span, report.window ? `istio ${report.window}` : ''].filter(Boolean).join(', '),
      },
    },
    spec: { podSelector: { matchLabels: podSelector }, policyTypes: ['Ingress'], ingress },
  }
  return {
    ok: true,
    value: {
      namespace, workload, name, policy, allowed, excluded, skipped,
      ...(report.since ? { since: report.since } : {}),
      ...(report.until ? { until: report.until } : {}),
      ...(report.window ? { window: report.window } : {}),
    },
  }
}
