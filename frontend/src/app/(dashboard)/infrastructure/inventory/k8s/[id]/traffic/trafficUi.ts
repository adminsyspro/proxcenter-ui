import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import type { TrafficEdge, TrafficEdgeKind, TrafficNode, TrafficReport } from '@/lib/k8s/traffic/model'

export const TRAFFIC_ICON = 'ri-route-line'
export const PAGE_SIZES = [10, 25, 50]

/** Cilium identities the view names; any other shows its own name. */
export const KNOWN_IDENTITIES = ['host', 'remote-node', 'kube-apiserver', 'health', 'ingress', 'init', 'unmanaged', 'unmeshed'] as const

const IDENTITY_ICONS: Record<string, string> = {
  host: 'ri-server-line',
  'remote-node': 'ri-server-line',
  'kube-apiserver': 'ri-command-line',
  health: 'ri-heart-pulse-line',
  ingress: 'ri-door-open-line',
  unmeshed: 'ri-user-unfollow-line',
}

/** The icon of a graph node: its workload kind's, or the outside world's, or an identity's. */
export function nodeIcon(n: Pick<TrafficNode, 'kind' | 'workloadKind' | 'identity'>): { icon: string; iconImg?: string } {
  if (n.kind === 'world') return { icon: 'ri-earth-line' }
  if (n.kind === 'identity') return { icon: IDENTITY_ICONS[n.identity ?? ''] ?? 'ri-shield-user-line' }
  const def = kindByApiKind(n.kind === 'pod' ? 'Pod' : (n.workloadKind ?? ''))
  return def ? { icon: def.icon, iconImg: def.iconImg } : { icon: 'ri-box-3-line' }
}

/** The micro-segmentation map's colours, so a pair reads the same in both: unprotected red and dashed, blocked blue, allowed green. */
export const EDGE_COLORS: Record<TrafficEdgeKind, string> = { allowed: '#2e7d32', blocked: '#1565c0', unprotected: '#e53935', unknown: '#9e9e9e' }
/** The pair kinds the toolbar filters, in the micro-segmentation map's order. */
export const FILTERED_KINDS = ['unprotected', 'blocked', 'allowed'] as const
/** Which kind wins when pairs are merged (a folded namespace): the one that most needs a look. */
export const KIND_RANK: Record<TrafficEdgeKind, number> = { unknown: 0, allowed: 1, unprotected: 2, blocked: 3 }

export const STATUS_LOOK: Record<TrafficEdgeKind, { color: 'success' | 'error' | 'info' | 'default'; icon: string }> = {
  allowed: { color: 'success', icon: 'ri-checkbox-circle-line' },
  unprotected: { color: 'error', icon: 'ri-error-warning-line' },
  blocked: { color: 'info', icon: 'ri-forbid-line' },
  unknown: { color: 'default', icon: 'ri-question-line' },
}

export interface TrafficFilter {
  /** Show the pairs touching the cluster's own plumbing (kube-system, istio-system, host, health...). */
  system: boolean
  /** The pair kinds shown; a pair whose coverage is unknown always shows. */
  kinds: ReadonlySet<TrafficEdgeKind>
  search: string
}

/** The nodes and edges left by the filter: an edge stays when it passes, a node when an edge uses it. */
export function filterTraffic(report: Pick<TrafficReport, 'nodes' | 'edges'>, f: TrafficFilter): { nodes: TrafficNode[]; edges: TrafficEdge[] } {
  const byId = new Map(report.nodes.map(n => [n.id, n]))
  const q = f.search.trim().toLowerCase()
  const matches = (n: TrafficNode | undefined) => !!n && (n.name.toLowerCase().includes(q) || (n.namespace ?? '').toLowerCase().includes(q))
  const edges = report.edges.filter(e => {
    const s = byId.get(e.source)
    const d = byId.get(e.target)
    // Without the cluster's internals, a pair touching its plumbing (DNS, sidecars to istiod, Prometheus scraping, node probes) is left out.
    if (!f.system && (s?.system || d?.system)) return false
    if (e.kind !== 'unknown' && !f.kinds.has(e.kind)) return false
    return !q || matches(s) || matches(d)
  })
  const used = new Set(edges.flatMap(e => [e.source, e.target]))
  return { nodes: report.nodes.filter(n => used.has(n.id)), edges }
}

/** The share of a pair's traffic Istio saw over mutual TLS: all, part, none, or nothing to say. */
export function mtlsState(m: { requests: number; connections: number; mtls: number } | undefined): 'all' | 'partial' | 'none' | null {
  if (!m) return null
  const total = m.requests + m.connections
  if (total <= 0) return null
  if (m.mtls >= total) return 'all'
  return m.mtls > 0 ? 'partial' : 'none'
}

/** Stroke width of an edge, by its share of the busiest edge's flows (logarithmic): fine lines, 1.25 to 2.5 px. */
export function edgeWidth(flows: number, max: number): number {
  if (max <= 0 || flows <= 0) return 1.25
  return 1.25 + (1.25 * Math.log1p(flows)) / Math.log1p(max)
}

/** "TCP/80, UDP/53 +2": the busiest ports of an edge. */
export function portsLabel(e: Pick<TrafficEdge, 'ports'>, max = 3): string {
  const shown = e.ports.slice(0, max).map(p => (p.port ? `${p.protocol}/${p.port}` : p.protocol || '?'))
  const rest = e.ports.length - max
  return rest > 0 ? `${shown.join(', ')} +${rest}` : shown.join(', ')
}

export function readErrorKey(error: string): 'forbidden' | 'notFound' | 'relay' | 'prometheus' | 'unreachable' {
  if (error === 'forbidden') return 'forbidden'
  if (error === 'not_found') return 'notFound'
  if (error === 'relay') return 'relay'
  if (error === 'prometheus') return 'prometheus'
  return 'unreachable'
}
