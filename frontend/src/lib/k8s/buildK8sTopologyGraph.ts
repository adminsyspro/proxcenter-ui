import type { Node, Edge } from '@xyflow/react'
import type { K8sTopologyData } from './topologyTypes'
import type { GroupSummary } from './topology/view'
import { packBoxes } from './packBoxes'
import { layoutGraph } from '@/app/(dashboard)/infrastructure/topology/lib/layoutGraph'

// Fixed card dimensions per kind
const LEAF_WIDTH = 220
const LEAF_HEIGHT = 80
const K8S_NODE_WIDTH = 200
const K8S_NODE_HEIGHT = 90
const GROUP_HEADER = 40
const GROUP_PADDING = 16
export const INFRA_GAP = 80
// Minimum group box size when empty
const MIN_GROUP_WIDTH = 260
const MIN_GROUP_HEIGHT = GROUP_HEADER + GROUP_PADDING * 2 + LEAF_HEIGHT
// A folded frame: its header and a summary line.
const COLLAPSED_WIDTH = 300
const COLLAPSED_HEIGHT = GROUP_HEADER + 56

export interface BuildGraphOptions {
  /** The Proxmox hosts and their nodes below the workloads (the Nodes tab has them alone). */
  withInfra?: boolean
  /** Frames drawn folded, with their summary. */
  collapsed?: Set<string>
  summaries?: Map<string, GroupSummary>
  /** Icon of the frames: a namespace, an application, or everything. */
  frameIcon?: string
  onToggleGroup?: (key: string) => void
  /** Width of a row of frames, to fit the visible canvas. */
  maxRowWidth?: number
}

/** Room between the open frames and the wall of folded ones. */
const FOLDED_GAP = 40

type Box = { id: string; width: number; height: number }
type Resource = K8sTopologyData['resources'][number]
type Group = K8sTopologyData['groups'][number]

/** A resource card, placed by the frame's layout. */
function leafNode(res: Resource, groupId: string): Node {
  return {
    id: res.id,
    type: res.kind,
    position: { x: 0, y: 0 },
    parentId: groupId,
    extent: 'parent' as const,
    width: LEAF_WIDTH,
    height: LEAF_HEIGHT,
    style: { width: LEAF_WIDTH, height: LEAF_HEIGHT },
    data: {
      width: LEAF_WIDTH,
      height: LEAF_HEIGHT,
      kind: res.kind,
      name: res.name,
      subline: res.subline,
      healthy: res.healthy,
      reason: res.reason,
      detailRef: res.detailRef ?? { kind: res.kind, namespace: res.namespace, name: res.name, uid: res.uid },
      incomplete: res.incomplete,
      synthetic: res.synthetic,
      podCount: res.podCount,
      healthyCount: res.healthyCount,
      completed: res.completed,
      failed: res.failed,
      active: res.active,
      nodePlacement: res.nodePlacement,
      storage: res.storage,
      restarts: res.restarts,
      warnings: res.warnings,
      namespace: res.namespace,
      uid: res.uid,
    },
  }
}

/** The cards of a frame laid out left to right, shifted under its header, and the frame's size. */
function layOutFrame(children: Node[], edges: K8sTopologyData['edges'], folded: boolean): { nodes: Node[]; width: number; height: number } {
  if (children.length === 0) {
    return { nodes: [], width: folded ? COLLAPSED_WIDTH : MIN_GROUP_WIDTH, height: folded ? COLLAPSED_HEIGHT : MIN_GROUP_HEIGHT }
  }
  const ids = new Set(children.map((n) => n.id))
  const intraEdges: Edge[] = edges
    .filter((e) => ids.has(e.source) && ids.has(e.target))
    .map((e) => ({ id: `e-${e.source}-${e.target}`, source: e.source, target: e.target, type: 'smoothstep' as const, data: { rel: e.rel, crossGroup: e.crossGroup ?? false } }))
  const laid = layoutGraph(children, intraEdges, { rankdir: 'LR' }).nodes
  let maxX = 0
  let maxY = 0
  for (const n of laid) {
    maxX = Math.max(maxX, n.position.x + ((n.data as { width?: number }).width ?? LEAF_WIDTH))
    maxY = Math.max(maxY, n.position.y + ((n.data as { height?: number }).height ?? LEAF_HEIGHT))
  }
  return {
    nodes: laid.map((n) => ({ ...n, position: { x: n.position.x + GROUP_PADDING, y: n.position.y + GROUP_HEADER + GROUP_PADDING } })),
    width: Math.max(MIN_GROUP_WIDTH, maxX + GROUP_PADDING * 2),
    height: Math.max(MIN_GROUP_HEIGHT, maxY + GROUP_HEADER + GROUP_PADDING * 2),
  }
}

/** A frame and its cards. */
function frameNodes(group: Group, data: K8sTopologyData, opts: BuildGraphOptions): { frame: Node; children: Node[]; box: Box } {
  const groupId = `appGroup-${group.key}`
  const folded = opts.collapsed?.has(group.key) ?? false
  const children = data.resources.filter((r) => r.groupKey === group.key).map((r) => leafNode(r, groupId))
  const laid = layOutFrame(children, data.edges, folded)
  const summary = opts.summaries?.get(group.key)
  const frame: Node = {
    id: groupId,
    type: 'appGroup',
    position: { x: 0, y: 0 }, // set when the frames are packed
    width: laid.width,
    height: laid.height,
    style: { width: laid.width, height: laid.height },
    data: {
      width: laid.width,
      height: laid.height,
      label: group.label,
      groupKey: group.key,
      shared: group.shared,
      count: summary?.total ?? group.count,
      collapsed: folded,
      summary,
      icon: opts.frameIcon,
      onToggle: opts.onToggleGroup,
    },
  }
  return { frame, children: laid.nodes, box: { id: groupId, width: laid.width, height: laid.height } }
}

/** Positions of the frames: the open ones first, the folded ones in rows below; and the bottom of it all. */
function packFrames(boxes: Box[], collapsed: Set<string> | undefined, maxRowWidth: number): { positions: Map<string, { x: number; y: number }>; bottom: number } {
  const isFolded = (b: Box) => collapsed?.has(b.id.slice('appGroup-'.length)) ?? false
  const openBoxes = boxes.filter((b) => !isFolded(b))
  const height = new Map(boxes.map((b) => [b.id, b.height]))
  const packedOpen = packBoxes(openBoxes, { maxRowWidth })
  const openBottom = packedOpen.reduce((m, p) => Math.max(m, p.y + (height.get(p.id) ?? 0)), 0)
  const shift = openBoxes.length ? openBottom + FOLDED_GAP : 0
  const packed = [...packedOpen, ...packBoxes(boxes.filter(isFolded), { maxRowWidth }).map((p) => ({ ...p, y: p.y + shift }))]
  const positions = new Map(packed.map((p) => [p.id, { x: p.x, y: p.y }]))
  const bottom = packed.reduce((m, p) => Math.max(m, p.y + (height.get(p.id) ?? MIN_GROUP_HEIGHT)), 0)
  return { positions, bottom }
}

/** The Proxmox hosts (declared, plus one for each host id a node names that is not declared) and their nodes. */
function infraNodes(data: K8sTopologyData, offsetY: number): Node[] {
  const declared = new Set(data.infra.hosts.map((h) => h.id))
  const syntheticHosts = [...new Set(data.infra.k8sNodes.map((kn) => kn.hostId).filter((h) => !declared.has(h)))].map((sid) => ({
    id: sid,
    hostName: sid === 'unmapped' ? 'Unmapped' : sid,
    clusterName: undefined as string | undefined,
    connectionId: undefined as string | undefined,
  }))
  const nodes: Node[] = []
  const boxes: Box[] = []
  for (const host of [...data.infra.hosts, ...syntheticHosts]) {
    const hostId = `proxmoxHost-${host.id}`
    const hostK8sNodes = data.infra.k8sNodes.filter((n) => n.hostId === host.id)
    const hostWidth = Math.max(MIN_GROUP_WIDTH, Math.max(1, hostK8sNodes.length) * (K8S_NODE_WIDTH + GROUP_PADDING) + GROUP_PADDING)
    const hostHeight = GROUP_HEADER + GROUP_PADDING * 2 + K8S_NODE_HEIGHT
    boxes.push({ id: hostId, width: hostWidth, height: hostHeight })
    nodes.push(
      {
        id: hostId,
        type: 'proxmoxHost',
        position: { x: 0, y: offsetY }, // x set when the hosts are packed
        width: hostWidth,
        height: hostHeight,
        style: { width: hostWidth, height: hostHeight },
        data: { width: hostWidth, height: hostHeight, hostName: host.hostName, clusterName: host.clusterName, connectionId: host.connectionId, hostId: host.id },
      },
      ...hostK8sNodes.map((kn, idx) => ({
        id: kn.id,
        type: 'k8sNode',
        position: { x: GROUP_PADDING + idx * (K8S_NODE_WIDTH + GROUP_PADDING), y: GROUP_HEADER + GROUP_PADDING },
        parentId: hostId,
        extent: 'parent' as const,
        width: K8S_NODE_WIDTH,
        height: K8S_NODE_HEIGHT,
        style: { width: K8S_NODE_WIDTH, height: K8S_NODE_HEIGHT },
        data: {
          width: K8S_NODE_WIDTH,
          height: K8S_NODE_HEIGHT,
          name: kn.name,
          ready: kn.ready,
          version: kn.version,
          internalIP: kn.internalIP,
          detailRef: kn.detailRef,
          match: kn.match,
          unmatchedReason: kn.unmatchedReason,
          uid: kn.uid,
          hostId: kn.hostId,
          hostName: host.hostName,
          clusterName: host.clusterName,
        },
      })),
    )
  }
  for (const p of packBoxes(boxes, { maxRowWidth: 1600 })) {
    const hNode = nodes.find((n) => n.id === p.id)
    if (hNode) hNode.position = { x: p.x, y: offsetY + p.y }
  }
  return nodes
}

/** The links between resources, and where each pod group runs (hidden until selected). */
function graphEdges(data: K8sTopologyData, withPlacement: boolean): Edge[] {
  const ids = new Set(data.resources.map((r) => r.id))
  const edges: Edge[] = data.edges
    .filter((e) => ids.has(e.source) && ids.has(e.target))
    .map((e) => ({ id: `e-${e.source}-${e.target}`, source: e.source, target: e.target, type: 'smoothstep', data: { rel: e.rel, crossGroup: e.crossGroup ?? false } }))
  if (!withPlacement) return edges
  const k8sNodeByName = new Map(data.infra.k8sNodes.map((n) => [n.name, n]))
  for (const res of data.resources) {
    if (res.kind !== 'podGroup') continue
    for (const nodeName of res.nodePlacement ?? []) {
      const kn = k8sNodeByName.get(nodeName)
      if (kn) edges.push({ id: `placement-${res.id}-${kn.id}`, source: res.id, target: kn.id, type: 'smoothstep', animated: true, hidden: true, data: { kind: 'placement' } })
    }
  }
  return edges
}

export function buildK8sTopologyGraph(data: K8sTopologyData, opts: BuildGraphOptions = {}): { nodes: Node[]; edges: Edge[] } {
  const { withInfra = true, collapsed, maxRowWidth = 1600 } = opts
  const frames = data.groups.map((g) => frameNodes(g, data, opts))
  const { positions, bottom } = packFrames(frames.map((f) => f.box), collapsed, maxRowWidth)
  const nodes: Node[] = frames.flatMap((f) => [{ ...f.frame, position: positions.get(f.frame.id) ?? f.frame.position }, ...f.children])
  const infra = withInfra && data.infra.bridgeStatus === 'enabled'
  if (infra) nodes.push(...infraNodes(data, bottom + INFRA_GAP))
  return { nodes, edges: graphEdges(data, infra) }
}
