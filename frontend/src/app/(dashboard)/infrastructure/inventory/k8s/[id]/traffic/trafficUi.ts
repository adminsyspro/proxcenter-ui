import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import type { TrafficEdge, TrafficNode, TrafficReport } from '@/lib/k8s/traffic/model'

export const TRAFFIC_ICON = 'ri-route-line'
export const PAGE_SIZES = [10, 25, 50]

/** Cilium identities the view names; any other shows its own name. */
export const KNOWN_IDENTITIES = ['host', 'remote-node', 'kube-apiserver', 'health', 'ingress', 'init', 'unmanaged'] as const

const IDENTITY_ICONS: Record<string, string> = {
  host: 'ri-server-line',
  'remote-node': 'ri-server-line',
  'kube-apiserver': 'ri-command-line',
  health: 'ri-heart-pulse-line',
  ingress: 'ri-door-open-line',
}

/** The icon of a graph node: its workload kind's, or the outside world's, or an identity's. */
export function nodeIcon(n: Pick<TrafficNode, 'kind' | 'workloadKind' | 'identity'>): { icon: string; iconImg?: string } {
  if (n.kind === 'world') return { icon: 'ri-earth-line' }
  if (n.kind === 'identity') return { icon: IDENTITY_ICONS[n.identity ?? ''] ?? 'ri-shield-user-line' }
  const def = kindByApiKind(n.kind === 'pod' ? 'Pod' : (n.workloadKind ?? ''))
  return def ? { icon: def.icon, iconImg: def.iconImg } : { icon: 'ri-box-3-line' }
}

export interface TrafficFilter {
  /** Show the edges between two pieces of the cluster's own plumbing (kube-system, host, health...). */
  system: boolean
  dropsOnly: boolean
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
    if (!f.system && s?.system && d?.system) return false
    if (f.dropsOnly && e.dropped === 0) return false
    return !q || matches(s) || matches(d)
  })
  const used = new Set(edges.flatMap(e => [e.source, e.target]))
  return { nodes: report.nodes.filter(n => used.has(n.id)), edges }
}

/** Stroke width of an edge, by its share of the busiest edge's flows (logarithmic). */
export function edgeWidth(flows: number, max: number): number {
  if (max <= 0 || flows <= 0) return 1.5
  return 1.5 + (4.5 * Math.log1p(flows)) / Math.log1p(max)
}

/** "TCP/80, UDP/53 +2": the busiest ports of an edge. */
export function portsLabel(e: Pick<TrafficEdge, 'ports'>, max = 3): string {
  const shown = e.ports.slice(0, max).map(p => (p.port ? `${p.protocol}/${p.port}` : p.protocol || '?'))
  const rest = e.ports.length - max
  return rest > 0 ? `${shown.join(', ')} +${rest}` : shown.join(', ')
}

export function readErrorKey(error: string): 'forbidden' | 'notFound' | 'relay' | 'unreachable' {
  if (error === 'forbidden') return 'forbidden'
  if (error === 'not_found') return 'notFound'
  if (error === 'relay') return 'relay'
  return 'unreachable'
}
