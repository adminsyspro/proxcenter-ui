// Hubble's flows turned into a graph of who talks to whom: one node per
// workload (or bare pod, or Cilium identity such as the host or the outside
// world), one edge per pair, with its ports, its counts, its drops and why.
// Replies are left out (a connection is counted once, from its initiator), and
// so are drops Hubble cannot attribute to any endpoint (non-IP frames) and
// frames between two outside addresses (the node's link). Pure: no I/O.

import type { Flow, FlowEndpoint } from './hubble'
import { isolationOf, labelMap, type Isolation, type IsolatingPolicy } from './policies'
import type { IstioPair, IstioWindow } from './istio'

export type TrafficNodeKind = 'workload' | 'pod' | 'world' | 'identity'

export interface TrafficNode {
  id: string
  kind: TrafficNodeKind
  name: string
  namespace?: string
  /** Deployment, StatefulSet... for a workload. */
  workloadKind?: string
  /** Cilium's identity (host, remote-node, kube-apiserver, health...) for an identity node. */
  identity?: string
  /** Part of the cluster's own plumbing: kube-system and Cilium's identities other than the outside world. */
  system: boolean
  /** The policies isolating a workload or pod, when the policies could be read. */
  isolation?: Isolation
}

/**
 * The state of a pair, worded as the micro-segmentation map words it: allowed by a rule (a policy isolates one
 * of its ends), unprotected (nothing filters it), blocked (every flow dropped), unknown (policies unreadable).
 */
export type TrafficEdgeKind = 'allowed' | 'unprotected' | 'blocked' | 'unknown'

export interface TrafficPort {
  protocol: string
  port?: number
  flows: number
  dropped: number
}

export interface TrafficEdge {
  id: string
  source: string
  target: string
  kind: TrafficEdgeKind
  flows: number
  dropped: number
  ports: TrafficPort[]
  /** Why flows were dropped, most frequent first. */
  dropReasons: { reason: string; count: number }[]
  /** Network policies Hubble named as denying the flows. */
  deniedBy: string[]
  /** Addresses and DNS names reached outside the cluster (world edges), a few at most. */
  remotes: string[]
  /** Kubernetes Services the flows were addressed to. */
  services: string[]
  http?: { requests: number; errors: number }
  /** What Istio measured on the pair over its window: requests, errors, mutual TLS, latency, TCP connections. */
  mesh?: TrafficMesh
  /** Unix milliseconds. */
  lastSeen: number
}

export interface TrafficMesh {
  protocol: string
  requests: number
  errors: number
  /** Requests and connections sent over mutual TLS. */
  mtls: number
  connections: number
  p95Ms?: number
}

export type TrafficSource = 'hubble' | 'istio'

export interface TrafficReport {
  /** Where the graph comes from: Hubble's flows, Istio's metrics, or both. */
  sources: TrafficSource[]
  /** The sources that could not be read this time (the graph shows the others). */
  failed?: TrafficSource[]
  /** Istio's window, when Istio is a source. */
  window?: IstioWindow
  /** Flows read from Hubble, and the time they cover (Unix ms). */
  flows: number
  since?: number
  until?: number
  /** Flows left out: replies, and drops with no endpoint. */
  replies: number
  unattributed: number
  /** Events Hubble reported as lost (ring buffer overrun). */
  lost: number
  nodes: TrafficNode[]
  edges: TrafficEdge[]
  /** More pairs than the graph keeps: the busiest are kept. */
  truncated: boolean
  /** The network policies were read: edges say whether a rule covers them. */
  coverage: boolean
}

export const MAX_EDGES = 300
const MAX_REMOTES = 8
// The cluster's own plumbing: Kubernetes' and Istio's control planes (Prometheus scraping every sidecar lives there).
const SYSTEM_NAMESPACES = new Set(['kube-system', 'istio-system'])

/** The kind of a pair from its counts and the isolation of its two ends. */
export function edgeKind(e: Pick<TrafficEdge, 'flows' | 'dropped'>, src: TrafficNode, dst: TrafficNode, coverage: boolean): TrafficEdgeKind {
  if (e.flows > 0 && e.dropped === e.flows) return 'blocked'
  if (!coverage) return 'unknown'
  if ((dst.isolation?.ingress.length ?? 0) > 0 || (src.isolation?.egress.length ?? 0) > 0) return 'allowed'
  // A workload whose labels are unknown (seen by Istio only, not found among the workloads) may be isolated.
  const unread = (n: TrafficNode) => (n.kind === 'workload' || n.kind === 'pod') && !n.isolation
  return unread(src) || unread(dst) ? 'unknown' : 'unprotected'
}

function nodeOf(ep: FlowEndpoint): TrafficNode | null {
  if (ep.workload?.name && ep.namespace) {
    return {
      id: `w:${ep.namespace}/${ep.workload.kind}/${ep.workload.name}`,
      kind: 'workload',
      name: ep.workload.name,
      namespace: ep.namespace,
      workloadKind: ep.workload.kind,
      system: SYSTEM_NAMESPACES.has(ep.namespace),
    }
  }
  if (ep.pod && ep.namespace) {
    return { id: `p:${ep.namespace}/${ep.pod}`, kind: 'pod', name: ep.pod, namespace: ep.namespace, system: SYSTEM_NAMESPACES.has(ep.namespace) }
  }
  if (ep.reserved === 'world' || ep.reserved?.startsWith('world')) return { id: 'world', kind: 'world', name: 'world', system: false }
  if (ep.reserved && ep.reserved !== 'unknown') return { id: `i:${ep.reserved}`, kind: 'identity', name: ep.reserved, identity: ep.reserved, system: true }
  return null
}

function remoteOf(ep: FlowEndpoint): string | null {
  return ep.names[0] ?? (ep.ip || null)
}

interface Building {
  edge: TrafficEdge
  ports: Map<string, TrafficPort>
  reasons: Map<string, number>
  denied: Set<string>
  remotes: Set<string>
  services: Set<string>
}

function countPort(b: Building, f: Flow, dropped: boolean): void {
  const key = `${f.protocol}/${f.port ?? ''}`
  const p = b.ports.get(key) ?? { protocol: f.protocol, ...(f.port ? { port: f.port } : {}), flows: 0, dropped: 0 }
  p.flows += 1
  if (dropped) p.dropped += 1
  b.ports.set(key, p)
}

/** The outside address of a flow to or from the world, a few per edge. */
function noteRemote(b: Building, f: Flow): void {
  if (b.remotes.size >= MAX_REMOTES) return
  let ep: FlowEndpoint | null = null
  if (b.edge.target === 'world') ep = f.destination
  else if (b.edge.source === 'world') ep = f.source
  const r = ep ? remoteOf(ep) : null
  if (r) b.remotes.add(r)
}

function countHttp(e: TrafficEdge, code: number): void {
  e.http ??= { requests: 0, errors: 0 }
  e.http.requests += 1
  if (code >= 500 || code === 0) e.http.errors += 1
}

function addTo(b: Building, f: Flow): void {
  const e = b.edge
  const dropped = f.verdict === 'dropped'
  e.flows += 1
  if (dropped) e.dropped += 1
  e.lastSeen = Math.max(e.lastSeen, f.time)
  countPort(b, f, dropped)
  if (dropped && f.dropReason) b.reasons.set(f.dropReason, (b.reasons.get(f.dropReason) ?? 0) + 1)
  for (const d of f.deniedBy) b.denied.add(d)
  noteRemote(b, f)
  if (f.destination.service) b.services.add(f.destination.service)
  if (f.http) countHttp(e, f.http.code)
}

function finish(b: Building): TrafficEdge {
  return {
    ...b.edge,
    ports: [...b.ports.values()].sort((a, c) => c.flows - a.flows),
    dropReasons: [...b.reasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, c) => c.count - a.count),
    deniedBy: [...b.denied].sort((a, c) => a.localeCompare(c)),
    remotes: [...b.remotes],
    services: [...b.services].sort((a, c) => a.localeCompare(c)),
  }
}

function newEdge(id: string, source: string, target: string): Building {
  return {
    edge: { id, source, target, kind: 'unknown', flows: 0, dropped: 0, ports: [], dropReasons: [], deniedBy: [], remotes: [], services: [], lastSeen: 0 },
    ports: new Map(), reasons: new Map(), denied: new Set(), remotes: new Set(), services: new Set(),
  }
}

/** The two ends of a flow to count, or why it is not counted. */
function endsOf(f: Flow, namespace?: string): { src: TrafficNode; dst: TrafficNode } | 'reply' | 'unattributed' | 'outside' {
  if (f.isReply === true) return 'reply'
  const src = nodeOf(f.source)
  const dst = nodeOf(f.destination)
  // Neither side in the cluster: frames Cilium saw on the node's link (broadcast, multicast), not the cluster's traffic.
  if (!src || !dst || (src.kind === 'world' && dst.kind === 'world')) return 'unattributed'
  if (namespace && src.namespace !== namespace && dst.namespace !== namespace) return 'outside'
  return { src, dst }
}

function timeSpan(flows: Flow[]): { since?: number; until?: number } {
  let since: number | undefined
  let until: number | undefined
  for (const { time } of flows) {
    if (time <= 0) continue
    since = Math.min(since ?? time, time)
    until = Math.max(until ?? time, time)
  }
  return since === undefined ? {} : { since, until }
}

/** The isolation of a workload or pod node, from the labels Hubble gave for it. */
function isolate(node: TrafficNode, ep: FlowEndpoint, policies: IsolatingPolicy[] | null | undefined): void {
  if (!policies || node.isolation || !node.namespace || (node.kind !== 'workload' && node.kind !== 'pod')) return
  node.isolation = isolationOf(node.namespace, labelMap(ep.labels ?? []), policies)
}

/** A client Istio saw without a sidecar: inside or outside the cluster, it cannot say. */
const UNMESHED: TrafficNode = { id: 'i:unmeshed', kind: 'identity', name: 'unmeshed', identity: 'unmeshed', system: false }

export interface BuildOptions {
  namespace?: string
  lost?: number
  policies?: IsolatingPolicy[] | null
  /** Istio's pairs, merged into the graph: on the same nodes as Hubble's when both see a workload. */
  istio?: IstioPair[]
  /** The pod template labels of workloads by "namespace/name", for the isolation of those only Istio saw. */
  workloadLabels?: Map<string, string[]>
  sources?: TrafficSource[]
  failed?: TrafficSource[]
  window?: IstioWindow
}

function addMesh(e: TrafficEdge, p: IstioPair): void {
  const m = e.mesh ?? { protocol: p.protocol, requests: 0, errors: 0, mtls: 0, connections: 0 }
  m.requests += p.requests
  m.errors += p.errors
  m.mtls += p.mtls
  m.connections += p.connections
  if (p.p95Ms !== undefined) m.p95Ms = Math.max(m.p95Ms ?? 0, p.p95Ms)
  if (p.requests > 0 && m.protocol === 'tcp') m.protocol = p.protocol
  e.mesh = m
}

/** The graph's workload nodes by "namespace/name", to find the one Istio names; new ones are added as found. */
function workloadIndex(nodes: Map<string, TrafficNode>, opts: BuildOptions): (ns: string, name: string) => TrafficNode {
  const byName = new Map<string, TrafficNode>()
  for (const n of nodes.values()) if (n.namespace && (n.kind === 'workload' || n.kind === 'pod')) byName.set(`${n.namespace}/${n.name}`, n)
  return (ns, name) => {
    const key = `${ns}/${name}`
    let n = byName.get(key)
    if (!n) {
      n = { id: `w:${ns}//${name}`, kind: 'workload', name, namespace: ns, system: SYSTEM_NAMESPACES.has(ns) }
      const labels = opts.workloadLabels?.get(key)
      if (opts.policies && labels) n.isolation = isolationOf(ns, labelMap(labels), opts.policies)
      byName.set(key, n)
    }
    return n
  }
}

/** The destination node of a pair: the workload, else the outside world for a named service; null when unknown. */
function meshTarget(p: IstioPair, nodeFor: (ns: string, name: string) => TrafficNode, nodes: Map<string, TrafficNode>): TrafficNode | null {
  if (p.destination) return nodeFor(p.destination.namespace, p.destination.workload)
  if (p.service) return nodes.get('world') ?? { id: 'world', kind: 'world', name: 'world', system: false }
  return null
}

/** Istio's pairs on the graph's nodes: a workload Hubble already drew is the same node. Returns the pairs left out. */
function mergeIstio(pairs: IstioPair[], nodes: Map<string, TrafficNode>, edges: Map<string, Building>, opts: BuildOptions): number {
  const nodeFor = workloadIndex(nodes, opts)
  let unattributed = 0
  for (const p of pairs) {
    const src = p.source ? nodeFor(p.source.namespace, p.source.workload) : UNMESHED
    const dst = meshTarget(p, nodeFor, nodes)
    if (!dst) { unattributed += 1; continue }
    if (opts.namespace && src.namespace !== opts.namespace && dst.namespace !== opts.namespace) continue
    nodes.set(src.id, nodes.get(src.id) ?? src)
    nodes.set(dst.id, nodes.get(dst.id) ?? dst)
    const id = `${src.id}>${dst.id}`
    const b = edges.get(id) ?? newEdge(id, src.id, dst.id)
    edges.set(id, b)
    addMesh(b.edge, p)
    if (!p.destination && p.service && b.remotes.size < MAX_REMOTES) b.remotes.add(p.service)
  }
  return unattributed
}

/** The volume a pair is ranked and drawn by: Hubble's flows, else Istio's requests and connections. */
export function volumeOf(e: { flows: number; mesh?: { requests: number; connections: number } }): number {
  return e.flows || (e.mesh ? e.mesh.requests + e.mesh.connections : 0)
}

/**
 * The traffic graph of `flows` (and Istio's pairs); with `namespace`, only traffic from or to it. With
 * `policies` (null when they could not be read), each workload says which policies isolate it and each pair
 * whether a rule covers it.
 */
export function buildTraffic(flows: Flow[], opts: BuildOptions = {}): TrafficReport {
  const nodes = new Map<string, TrafficNode>()
  const edges = new Map<string, Building>()
  let replies = 0
  let unattributed = 0
  for (const f of flows) {
    const ends = endsOf(f, opts.namespace)
    if (ends === 'reply') replies += 1
    else if (ends === 'unattributed') unattributed += 1
    else if (ends !== 'outside') {
      const src = nodes.get(ends.src.id) ?? ends.src
      const dst = nodes.get(ends.dst.id) ?? ends.dst
      isolate(src, f.source, opts.policies)
      isolate(dst, f.destination, opts.policies)
      nodes.set(src.id, src)
      nodes.set(dst.id, dst)
      const id = `${src.id}>${dst.id}`
      const b = edges.get(id) ?? newEdge(id, src.id, dst.id)
      edges.set(id, b)
      addTo(b, f)
    }
  }
  if (opts.istio) unattributed += mergeIstio(opts.istio, nodes, edges, opts)
  const coverage = Array.isArray(opts.policies)
  const all = [...edges.values()].map(finish).map(e => ({ ...e, kind: edgeKind(e, nodes.get(e.source)!, nodes.get(e.target)!, coverage) }))
    .sort((a, c) => c.dropped - a.dropped || volumeOf(c) - volumeOf(a) || a.id.localeCompare(c.id))
  const kept = all.slice(0, MAX_EDGES)
  const used = new Set(kept.flatMap(e => [e.source, e.target]))
  return {
    sources: opts.sources ?? ['hubble'],
    ...(opts.failed?.length ? { failed: opts.failed } : {}),
    ...(opts.window ? { window: opts.window } : {}),
    flows: flows.length,
    ...timeSpan(flows),
    replies,
    unattributed,
    lost: opts.lost ?? 0,
    nodes: [...nodes.values()].filter(n => used.has(n.id)).sort((a, c) => a.id.localeCompare(c.id)),
    edges: kept,
    truncated: all.length > kept.length,
    coverage,
  }
}
