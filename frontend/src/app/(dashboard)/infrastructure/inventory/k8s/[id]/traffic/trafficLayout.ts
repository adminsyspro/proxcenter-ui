// The traffic graph as drawn: namespaces folded into one box when asked, the
// pairs between them merged, then placed left to right in the direction of
// the traffic. In the Groups rendering each namespace is a frame holding its
// workloads: the frames are laid out first, each on its own, then placed
// among themselves and the nodes outside any namespace (the outside world,
// Cilium identities), so frames never overlap. Pure: no React.

import { graphlib, layout as dagreLayout } from '@dagrejs/dagre'
import type { TrafficEdge, TrafficEdgeKind, TrafficNode } from '@/lib/k8s/traffic/model'
import { KIND_RANK } from './trafficUi'

export type Rendering = 'groups' | 'workloads'

export const CARD_W = 200
export const CARD_H = 54
const PAD = 14
export const HEADER_H = 34

/** A node of the drawing: a workload (or identity), or a folded namespace standing for its workloads. */
export interface ViewNode {
  id: string
  node?: TrafficNode
  /** A folded namespace: its name, the workloads it hides and the pairs between them. */
  folded?: { namespace: string; members: TrafficNode[]; internal: number }
}

/** A line of the drawing: one pair, or the pairs a folded namespace merges. */
export interface ViewEdge {
  id: string
  source: string
  target: string
  kind: TrafficEdgeKind
  flows: number
  dropped: number
  /** Istio's measures summed over the pairs, when it measured any. */
  mesh?: { requests: number; connections: number }
  pairs: TrafficEdge[]
}

export const foldedId = (namespace: string) => `ns:${namespace}`

/** The nodes once the `folded` namespaces stand for their workloads, and which box now holds each workload. */
function foldNodes(nodes: TrafficNode[], folded: ReadonlySet<string>) {
  const owner = new Map<string, string>()
  const groups = new Map<string, ViewNode>()
  const out: ViewNode[] = []
  for (const n of nodes) {
    if (!n.namespace || !folded.has(n.namespace)) { out.push({ id: n.id, node: n }); continue }
    const id = foldedId(n.namespace)
    owner.set(n.id, id)
    let g = groups.get(id)
    if (!g) {
      g = { id, folded: { namespace: n.namespace, members: [], internal: 0 } }
      groups.set(id, g)
      out.push(g)
    }
    g.folded!.members.push(n)
  }
  return { nodes: out, owner, groups }
}

/** The drawing's nodes and lines once the `folded` namespaces stand for their workloads. */
export function viewGraph(nodes: TrafficNode[], edges: TrafficEdge[], folded: ReadonlySet<string>): { nodes: ViewNode[]; edges: ViewEdge[] } {
  const { nodes: out, owner, groups } = foldNodes(nodes, folded)
  const lines = new Map<string, ViewEdge>()
  for (const e of edges) {
    const source = owner.get(e.source) ?? e.source
    const target = owner.get(e.target) ?? e.target
    if (source === target) {
      const g = groups.get(source)
      if (g?.folded) g.folded.internal += 1
      continue
    }
    const id = `${source}>${target}`
    const l = lines.get(id) ?? { id, source, target, kind: e.kind, flows: 0, dropped: 0, pairs: [] }
    l.flows += e.flows
    l.dropped += e.dropped
    if (e.mesh) l.mesh = { requests: (l.mesh?.requests ?? 0) + e.mesh.requests, connections: (l.mesh?.connections ?? 0) + e.mesh.connections }
    l.pairs.push(e)
    if (KIND_RANK[e.kind] > KIND_RANK[l.kind]) l.kind = e.kind
    lines.set(id, l)
  }
  return { nodes: out, edges: [...lines.values()] }
}

export interface Placed {
  id: string
  type: 'card' | 'frame' | 'folded'
  /** Relative to the parent frame when there is one. */
  x: number
  y: number
  width: number
  height: number
  parentId?: string
  view?: ViewNode
  /** A frame: its namespace and the workloads it holds. */
  frame?: { namespace: string; members: TrafficNode[] }
}

type Item = { id: string; width: number; height: number }
type Link = { source: string; target: string }

function layoutDir(items: Item[], links: Link[], ranksep: number, rankdir: 'LR' | 'TB') {
  const g = new graphlib.Graph({ multigraph: false })
  g.setDefaultEdgeLabel(() => ({}))
  g.setGraph({ rankdir, nodesep: rankdir === 'LR' ? 22 : 40, ranksep: rankdir === 'LR' ? ranksep : 60 })
  for (const i of items) g.setNode(i.id, { width: i.width, height: i.height })
  for (const l of links) if (l.source !== l.target && g.hasNode(l.source) && g.hasNode(l.target)) g.setEdge(l.source, l.target)
  dagreLayout(g)
  const at = new Map<string, { x: number; y: number }>()
  let maxX = 0
  let maxY = 0
  for (const i of items) {
    const p = g.node(i.id)
    const x = p.x - i.width / 2
    const y = p.y - i.height / 2
    at.set(i.id, { x, y })
    maxX = Math.max(maxX, x + i.width)
    maxY = Math.max(maxY, y + i.height)
  }
  // dagre leaves a margin at the top left: frames start at 0.
  const minX = Math.min(...items.map(i => at.get(i.id)!.x))
  const minY = Math.min(...items.map(i => at.get(i.id)!.y))
  for (const v of at.values()) { v.x -= minX; v.y -= minY }
  return { at, width: maxX - minX, height: maxY - minY }
}

/** The view's box, roughly: the layout that fills it best wins. */
const VIEW_RATIO = 4 / 3

/**
 * Left to right in the direction of the traffic; top to bottom instead when left to right would draw one long
 * thin line that the view could only show tiny (a few namespaces talking in a chain).
 */
function layout(items: Item[], links: Link[], ranksep = 100) {
  const lr = layoutDir(items, links, ranksep, 'LR')
  if (lr.width <= 2 * lr.height * VIEW_RATIO) return lr
  const tb = layoutDir(items, links, ranksep, 'TB')
  const scale = (l: { width: number; height: number }) => Math.min(VIEW_RATIO / Math.max(l.width, 1), 1 / Math.max(l.height, 1))
  return scale(tb) > scale(lr) ? tb : lr
}

const card = (v: ViewNode, x: number, y: number, parentId?: string): Placed =>
  ({ id: v.id, type: v.folded ? 'folded' : 'card', x, y, width: CARD_W, height: CARD_H, view: v, ...(parentId ? { parentId } : {}) })

export type Side = 'left' | 'right' | 'top' | 'bottom'

/**
 * The sides a line leaves and enters by: those facing each other, so a line never loops round its own card
 * (left to right between cards side by side, top to bottom between cards one above the other).
 */
export function sidesOf(placed: Placed[]): Map<string, { x: number; y: number }> {
  const byId = new Map(placed.map(p => [p.id, p]))
  const centres = new Map<string, { x: number; y: number }>()
  for (const p of placed) {
    const parent = p.parentId ? byId.get(p.parentId) : undefined
    centres.set(p.id, { x: (parent?.x ?? 0) + p.x + p.width / 2, y: (parent?.y ?? 0) + p.y + p.height / 2 })
  }
  return centres
}

export function facingSides(from: { x: number; y: number }, to: { x: number; y: number }): { source: Side; target: Side } {
  const dx = to.x - from.x
  const dy = to.y - from.y
  // Cards are wider than tall: a line goes sideways unless the other card is clearly above or below.
  if (Math.abs(dx) >= Math.abs(dy) * 1.5) return dx >= 0 ? { source: 'right', target: 'left' } : { source: 'left', target: 'right' }
  return dy >= 0 ? { source: 'bottom', target: 'top' } : { source: 'top', target: 'bottom' }
}

/** Where every node and frame goes; frames come before their workloads, as React Flow wants. */
export function placeTraffic(nodes: ViewNode[], edges: ViewEdge[], rendering: Rendering): Placed[] {
  if (!nodes.length) return []
  if (rendering === 'workloads') {
    const { at } = layout(nodes.map(n => ({ id: n.id, width: CARD_W, height: CARD_H })), edges)
    return nodes.map(n => card(n, at.get(n.id)!.x, at.get(n.id)!.y))
  }
  // Each namespace's workloads, laid out inside their frame.
  const byNamespace = new Map<string, ViewNode[]>()
  for (const n of nodes) {
    const ns = n.node?.namespace
    if (ns) byNamespace.set(ns, [...(byNamespace.get(ns) ?? []), n])
  }
  const frameOf = new Map<string, string>()
  const frames = new Map<string, { inner: ReturnType<typeof layout>; members: ViewNode[] }>()
  for (const [ns, members] of byNamespace) {
    const ids = new Set(members.map(m => m.id))
    const inner = layout(members.map(m => ({ id: m.id, width: CARD_W, height: CARD_H })), edges.filter(e => ids.has(e.source) && ids.has(e.target)), 70)
    frames.set(ns, { inner, members })
    for (const m of members) frameOf.set(m.id, `frame:${ns}`)
  }
  // Then the frames among the nodes outside any namespace.
  const outer = [
    ...[...frames].map(([ns, f]) => ({ id: `frame:${ns}`, width: f.inner.width + 2 * PAD, height: f.inner.height + HEADER_H + PAD })),
    ...nodes.filter(n => !frameOf.has(n.id)).map(n => ({ id: n.id, width: CARD_W, height: CARD_H })),
  ]
  const links = edges.map(e => ({ source: frameOf.get(e.source) ?? e.source, target: frameOf.get(e.target) ?? e.target }))
  const { at } = layout(outer, links)
  const placed: Placed[] = []
  for (const [ns, f] of frames) {
    const id = `frame:${ns}`
    const box = outer.find(o => o.id === id)!
    placed.push({ id, type: 'frame', x: at.get(id)!.x, y: at.get(id)!.y, width: box.width, height: box.height, frame: { namespace: ns, members: f.members.map(m => m.node!) } })
    for (const m of f.members) placed.push(card(m, f.inner.at.get(m.id)!.x + PAD, f.inner.at.get(m.id)!.y + HEADER_H, id))
  }
  for (const n of nodes) if (!frameOf.has(n.id)) placed.push(card(n, at.get(n.id)!.x, at.get(n.id)!.y))
  return placed
}
