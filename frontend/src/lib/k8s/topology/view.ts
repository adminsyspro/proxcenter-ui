// The cluster topology as it is drawn: frames by namespace, app or none,
// healthy frames folded, the kinds kept, the network path alone in flow mode,
// what a search finds and what a hovered resource links to.

import type { K8sTopologyData, K8sTopologyEdge, K8sTopologyGroup, K8sTopologyResource } from '@/lib/k8s/topologyTypes'

export type GroupMode = 'namespace' | 'app' | 'none'

/** Frames left open by default when there are this many or fewer. */
export const OPEN_UP_TO = 4

export const FLOW_KINDS = new Set(['ingress', 'service', 'deployment', 'statefulset', 'daemonset', 'job', 'cronjob', 'replicaset', 'podGroup', 'pod'])

/** Frame keys that no namespace or application can take. */
export const CLUSTER_FRAME = '__cluster'
export const ALL_FRAME = '__all'
const FLOW_RELS = new Set(['routes', 'selects', 'owns'])

const isJobGroup = (r: K8sTopologyResource) => typeof r.failed === 'number' || typeof r.active === 'number'

/** A failure: a card in error, or a Job group whose pods all failed (a running or retried Job is not one). */
export function isUnhealthy(r: K8sTopologyResource): boolean {
  if (r.healthy === false) return true
  return isJobGroup(r) && (r.failed ?? 0) > 0 && (r.completed ?? 0) === 0 && (r.active ?? 0) === 0
}

/** Not failed but not all there: a pod starting, unschedulable or not ready. */
export function isDegraded(r: K8sTopologyResource): boolean {
  if (isUnhealthy(r) || isJobGroup(r)) return false
  if (r.reason) return true
  return typeof r.podCount === 'number' && typeof r.healthyCount === 'number' && r.healthyCount < r.podCount
}

const nsKey = (ns: string) => `ns:${ns}`

function withCounts(groups: K8sTopologyGroup[], resources: K8sTopologyResource[]): K8sTopologyGroup[] {
  const count = new Map<string, number>()
  for (const r of resources) count.set(r.groupKey, (count.get(r.groupKey) ?? 0) + 1)
  return groups.filter(g => count.has(g.key)).map(g => ({ ...g, count: count.get(g.key)! }))
}

/** The same graph framed by namespace (a volume with its claim's), by app (as read), or in one frame. */
export function regroup(data: K8sTopologyData, mode: GroupMode): K8sTopologyData {
  if (mode === 'app') return data
  if (mode === 'none') {
    const resources = data.resources.map(r => ({ ...r, groupKey: ALL_FRAME }))
    return { ...data, resources, groups: [{ key: ALL_FRAME, label: '', count: resources.length }] }
  }
  const nsOf = new Map<string, string>()
  for (const r of data.resources) if (r.namespace) nsOf.set(r.id, r.namespace)
  for (const e of data.edges) {
    if (e.rel === 'claims' && !nsOf.has(e.target) && nsOf.has(e.source)) nsOf.set(e.target, nsOf.get(e.source)!)
  }
  const resources = data.resources.map(r => ({ ...r, groupKey: nsOf.has(r.id) ? nsKey(nsOf.get(r.id)!) : CLUSTER_FRAME }))
  const keys = [...new Set(resources.map(r => r.groupKey))].sort((a, b) => a.localeCompare(b))
  const groups: K8sTopologyGroup[] = keys.map(k => (k === CLUSTER_FRAME ? { key: k, label: '', count: 0 } : { key: k, label: k.slice(3), namespace: k.slice(3), count: 0 }))
  return { ...data, resources, groups: withCounts(groups, resources) }
}

/** Frames folded at first: the healthy ones, unless there are few frames. */
export function defaultCollapsed(data: K8sTopologyData, openUpTo = OPEN_UP_TO): Set<string> {
  if (data.groups.length <= openUpTo) return new Set()
  const troubled = new Set(data.resources.filter(isUnhealthy).map(r => r.groupKey))
  return new Set(data.groups.map(g => g.key).filter(k => !troubled.has(k)))
}

export interface GroupSummary { total: number; unhealthy: number; degraded: number; kindCounts: Record<string, number> }

export interface ViewOptions {
  /** Kinds kept; all when absent. */
  kinds?: Set<string>
  /** Network path only: ingress, services, workloads, pods. */
  flow?: boolean
  /** Folded frames: their resources leave the graph, their summary stays. */
  collapsed?: Set<string>
}

export function applyView(data: K8sTopologyData, opts: ViewOptions = {}): { data: K8sTopologyData; summaries: Map<string, GroupSummary> } {
  const kept = data.resources.filter(r => (!opts.kinds || opts.kinds.has(r.kind)) && (!opts.flow || FLOW_KINDS.has(r.kind)))
  const summaries = new Map<string, GroupSummary>()
  for (const r of kept) {
    const s = summaries.get(r.groupKey) ?? { total: 0, unhealthy: 0, degraded: 0, kindCounts: {} }
    s.total++
    if (isUnhealthy(r)) s.unhealthy++
    else if (isDegraded(r)) s.degraded++
    s.kindCounts[r.kind] = (s.kindCounts[r.kind] ?? 0) + 1
    summaries.set(r.groupKey, s)
  }
  const shown = kept.filter(r => !opts.collapsed?.has(r.groupKey))
  const ids = new Set(shown.map(r => r.id))
  const edges = data.edges.filter(e => ids.has(e.source) && ids.has(e.target) && (!opts.flow || FLOW_RELS.has(e.rel)))
  const groups = data.groups.filter(g => summaries.has(g.key))
  return { data: { ...data, groups, resources: shown, edges }, summaries }
}

/** Resources whose name, kind or namespace hold every word searched, and their frames. */
export function searchMatches(data: K8sTopologyData, q: string): { ids: Set<string>; groups: Set<string> } {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
  const ids = new Set<string>()
  const groups = new Set<string>()
  if (!terms.length) return { ids, groups }
  for (const r of data.resources) {
    const hay = `${r.name} ${r.kind} ${r.namespace ?? ''}`.toLowerCase()
    if (terms.every(t => hay.includes(t))) {
      ids.add(r.id)
      groups.add(r.groupKey)
    }
  }
  return { ids, groups }
}

export const edgeKey = (e: Pick<K8sTopologyEdge, 'source' | 'target'>) => `${e.source}->${e.target}`

/** The edges that start or end at a resource. */
export function linkedEdges(edges: K8sTopologyEdge[], id: string): Set<string> {
  return new Set(edges.filter(e => e.source === id || e.target === id).map(edgeKey))
}

const PATH_RELS = new Set(['owns', 'selects', 'routes'])
const LANDING_KINDS = new Set(['podGroup', 'pod'])

/** The way in to each failing pod group or pod: its workload, the Services selecting it, the Ingresses routing there. */
export function troublePath(data: K8sTopologyData): Set<string> {
  const into = new Map<string, K8sTopologyEdge[]>()
  for (const e of data.edges) {
    if (!PATH_RELS.has(e.rel)) continue
    into.set(e.target, [...(into.get(e.target) ?? []), e])
  }
  const path = new Set<string>()
  const queue = data.resources.filter(r => LANDING_KINDS.has(r.kind) && isUnhealthy(r)).map(r => r.id)
  const seen = new Set(queue)
  while (queue.length) {
    const id = queue.shift()!
    for (const e of into.get(id) ?? []) {
      path.add(edgeKey(e))
      if (!seen.has(e.source)) {
        seen.add(e.source)
        queue.push(e.source)
      }
    }
  }
  return path
}

