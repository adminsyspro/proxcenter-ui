'use client'
import { createContext, memo, useContext, useEffect, useMemo, useRef } from 'react'
import {
  Background, BaseEdge, Controls, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, getBezierPath, useReactFlow,
  type Edge, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Box, IconButton, Tooltip, Typography, useTheme } from '@mui/material'
import { useTranslations } from 'next-intl'
import { volumeOf, type TrafficNode } from '@/lib/k8s/traffic/model'
import { KindIcon } from '../KindIcon'
import { CARD_H, CARD_W, HEADER_H, facingSides, placeTraffic, sidesOf, type Placed, type Rendering, type Side, type ViewEdge, type ViewNode } from './trafficLayout'
import { EDGE_COLORS, edgeWidth, nodeIcon, portsLabel } from './trafficUi'

/** What the graph's nodes need besides their own data: names, the selection and its neighbours, the fold toggle. */
interface GraphContext {
  labelOf: (n: TrafficNode) => string
  captionOf: (n: TrafficNode) => string | undefined
  selected: string | null
  linked: Set<string> | null
  coverage: boolean
  onFold: (namespace: string) => void
  onSelectNamespace: (namespace: string) => void
}
const Ctx = createContext<GraphContext | null>(null)
const useGraph = () => useContext(Ctx)!

export type Selection = { type: 'node'; id: string } | { type: 'edge'; id: string } | { type: 'namespace'; namespace: string }

/** Whether a policy isolates the workload (in or out). */
export function isProtected(n: TrafficNode): boolean {
  return (n.isolation?.ingress.length ?? 0) + (n.isolation?.egress.length ?? 0) > 0
}

/** The shield of a workload: protected when a policy isolates it (in or out), its policies in the tooltip. */
function ProtectionMark({ node }: { node: TrafficNode }) {
  const t = useTranslations('kubernetes.traffic')
  const iso = node.isolation
  if (!iso) return null
  const names = [...new Set([...iso.ingress, ...iso.egress])]
  return (
    <Tooltip title={names.length ? t('panel.protectedBy', { names: names.join(', ') }) : t('panel.unprotectedNode')}>
      <Box component="span" sx={{ display: 'flex', color: names.length ? EDGE_COLORS.allowed : 'text.disabled', ml: 'auto', flexShrink: 0 }}>
        <i className={names.length ? 'ri-shield-check-line' : 'ri-shield-line'} style={{ fontSize: 16 }} />
      </Box>
    </Tooltip>
  )
}

const POSITIONS: Record<Side, Position> = { left: Position.Left, right: Position.Right, top: Position.Top, bottom: Position.Bottom }

/** A source and a target handle on each side: every line picks the sides facing the other card. */
function SideHandles() {
  return (
    <>
      {(Object.keys(POSITIONS) as Side[]).flatMap(side => [
        <Handle key={`s-${side}`} id={`s-${side}`} type="source" position={POSITIONS[side]} style={{ opacity: 0 }} isConnectable={false} />,
        <Handle key={`t-${side}`} id={`t-${side}`} type="target" position={POSITIONS[side]} style={{ opacity: 0 }} isConnectable={false} />,
      ])}
    </>
  )
}

const Card = memo(function Card({ id, data }: NodeProps<Node<{ view: ViewNode }>>) {
  const g = useGraph()
  const t = useTranslations('kubernetes.traffic')
  const v = data.view
  const dimmed = !!g.linked && !g.linked.has(id)
  const node = v.node
  const { icon, iconImg } = node ? nodeIcon(node) : { icon: 'ri-stack-line', iconImg: undefined }
  const label = node ? g.labelOf(node) : v.folded!.namespace
  const caption = node ? g.captionOf(node) : t('folded', { count: v.folded!.members.length })
  return (
    <Box
      sx={{
        width: CARD_W, height: CARD_H, px: 1.25, display: 'flex', alignItems: 'center', gap: 1,
        bgcolor: 'background.paper', border: '1px solid', borderColor: g.selected === id ? 'primary.main' : 'divider',
        borderRadius: 1, opacity: dimmed ? 0.35 : 1, cursor: 'pointer', '&:hover': { borderColor: 'primary.main' },
      }}
    >
      <SideHandles />
      <KindIcon icon={icon} iconImg={iconImg} size={20} />
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography variant="body2" noWrap sx={{ fontWeight: 600, lineHeight: 1.3 }} title={label}>{label}</Typography>
        {caption && <Typography variant="caption" noWrap sx={{ color: 'text.secondary', display: 'block', lineHeight: 1.2 }}>{caption}</Typography>}
      </Box>
      {node && <ProtectionMark node={node} />}
      {v.folded && (
        <Tooltip title={t('unfold')}>
          <IconButton size="small" aria-label={t('unfold')} onClick={e => { e.stopPropagation(); g.onFold(v.folded!.namespace) }}>
            <i className="ri-expand-diagonal-line" style={{ fontSize: 16 }} />
          </IconButton>
        </Tooltip>
      )}
    </Box>
  )
})

const Frame = memo(function Frame({ data }: NodeProps<Node<{ frame: NonNullable<Placed['frame']>; width: number; height: number }>>) {
  const g = useGraph()
  const t = useTranslations('kubernetes.traffic')
  const { namespace, members } = data.frame
  const isolated = members.filter(isProtected).length
  const selected = g.selected === `ns:${namespace}`
  return (
    <Box sx={{ width: data.width, height: data.height, border: '1px solid', borderColor: selected ? 'primary.main' : 'divider', borderRadius: 1.5, bgcolor: 'action.hover' }}>
      <Box
        onClick={e => { e.stopPropagation(); g.onSelectNamespace(namespace) }}
        sx={{ height: HEADER_H, px: 1.25, display: 'flex', alignItems: 'center', gap: 1, cursor: 'pointer', '&:hover .ns-name': { color: 'primary.main' } }}
      >
        <i className="ri-stack-line" style={{ fontSize: 16, opacity: 0.8 }} />
        <Typography className="ns-name" variant="body2" noWrap sx={{ fontWeight: 600, minWidth: 0 }} title={namespace}>{namespace}</Typography>
        <Box sx={{ flex: 1 }} />
        {g.coverage && (
          <Tooltip title={t('protectedCount', { protected: isolated, total: members.length })}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.25, flexShrink: 0, color: isolated ? EDGE_COLORS.allowed : 'text.disabled' }}>
              <i className={isolated ? 'ri-shield-check-line' : 'ri-shield-line'} style={{ fontSize: 14 }} />
              <Typography variant="caption" sx={{ color: 'text.secondary' }}>{isolated}/{members.length}</Typography>
            </Box>
          </Tooltip>
        )}
        <Tooltip title={t('fold')}>
          <IconButton size="small" aria-label={t('fold')} onClick={e => { e.stopPropagation(); g.onFold(namespace) }}>
            <i className="ri-collapse-diagonal-line" style={{ fontSize: 15 }} />
          </IconButton>
        </Tooltip>
      </Box>
    </Box>
  )
})

type LineData = { line: ViewEdge; label?: string; moving: boolean }

/** A pair: the micro-segmentation map's colour and dash for its kind, a dot running along it while traffic passes. */
function TrafficLine({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, markerEnd, style }: EdgeProps<Edge<LineData>>) {
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition })
  const d = data as LineData
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} interactionWidth={10} />
      {d.moving && (
        <circle r={2.25} fill={EDGE_COLORS[d.line.kind]} opacity={Number(style?.opacity ?? 1)}>
          <animateMotion dur="2.4s" repeatCount="indefinite" path={path} />
        </circle>
      )}
      {d.label && (
        <EdgeLabelRenderer>
          <Box sx={{ position: 'absolute', transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`, px: 0.5, borderRadius: 0.5, bgcolor: 'background.paper', fontSize: 11, color: 'text.secondary', pointerEvents: 'none' }}>
            {d.label}
          </Box>
        </EdgeLabelRenderer>
      )}
    </>
  )
}

const nodeTypes = { card: Card, frame: Frame, folded: Card }
const edgeTypes = { traffic: TrafficLine }

export interface TrafficGraphProps {
  nodes: ViewNode[]
  edges: ViewEdge[]
  rendering: Rendering
  coverage: boolean
  labelOf: (n: TrafficNode) => string
  captionOf: (n: TrafficNode) => string | undefined
  selection: Selection | null
  onSelect: (s: Selection | null) => void
  onFold: (namespace: string) => void
}

export function selectedId(s: Selection | null): string | null {
  if (!s) return null
  return s.type === 'namespace' ? `ns:${s.namespace}` : s.id
}

function toFlowNode(p: Placed): Node {
  return {
    id: p.id,
    type: p.type,
    position: { x: p.x, y: p.y },
    ...(p.parentId ? { parentId: p.parentId, extent: 'parent' as const } : {}),
    data: p.type === 'frame' ? { frame: p.frame, width: p.width, height: p.height } : { view: p.view },
    style: { width: p.width, height: p.height },
    selectable: p.type !== 'frame',
    zIndex: p.type === 'frame' ? 0 : 3,
  }
}

function GraphInner(props: TrafficGraphProps) {
  const { nodes, edges, rendering, coverage, labelOf, captionOf, selection, onSelect, onFold } = props
  const theme = useTheme()
  const { fitView } = useReactFlow()
  const max = useMemo(() => edges.reduce((m, e) => Math.max(m, volumeOf(e)), 0), [edges])
  const placed = useMemo(() => placeTraffic(nodes, edges, rendering), [nodes, edges, rendering])
  const sel = selectedId(selection)
  const focus = selection?.type === 'node' ? selection.id : null

  const linked = useMemo(() => {
    if (!focus) return null
    const ids = new Set([focus])
    for (const e of edges) if (e.source === focus || e.target === focus) { ids.add(e.source); ids.add(e.target) }
    return ids
  }, [focus, edges])

  const flowNodes = useMemo(() => placed.map(toFlowNode), [placed])

  const centres = useMemo(() => sidesOf(placed), [placed])
  const flowEdges: Edge[] = useMemo(() => edges.map(e => {
    const color = EDGE_COLORS[e.kind]
    const from = centres.get(e.source)
    const to = centres.get(e.target)
    const sides = from && to ? facingSides(from, to) : { source: 'right' as Side, target: 'left' as Side }
    const touches = !focus || e.source === focus || e.target === focus
    const width = edgeWidth(volumeOf(e), max)
    const pair = e.pairs.length === 1 ? e.pairs[0] : null
    return {
      id: e.id,
      source: e.source,
      target: e.target,
      type: 'traffic',
      sourceHandle: `s-${sides.source}`,
      targetHandle: `t-${sides.target}`,
      style: {
        stroke: color, strokeWidth: sel === e.id ? width + 1 : width, opacity: touches ? 0.9 : 0.12, cursor: 'pointer',
        strokeDasharray: e.kind === 'unprotected' ? '5 4' : undefined,
      },
      // The marker scales with the stroke and its head fills a quarter of its box: about 8 px long whatever the width.
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 32 / width, height: 32 / width },
      data: { line: e, moving: e.dropped < volumeOf(e), label: focus && touches && pair ? portsLabel(pair, 2) : undefined },
    }
  }), [edges, max, focus, sel, centres])

  // Fitted again when the graph changes and when its box does (the side panel opening or closing).
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!placed.length) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const fit = () => {
      clearTimeout(timer)
      timer = setTimeout(() => fitView({ padding: 0.08, duration: 250, maxZoom: 1.2 }), 80)
    }
    fit()
    const el = box.current
    const observer = el && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : null
    if (el) observer?.observe(el)
    return () => { clearTimeout(timer); observer?.disconnect() }
  }, [placed, fitView])

  const ctx = useMemo<GraphContext>(() => ({
    labelOf, captionOf, selected: sel, linked, coverage, onFold,
    onSelectNamespace: (namespace: string) => onSelect({ type: 'namespace', namespace }),
  }), [labelOf, captionOf, sel, linked, coverage, onFold, onSelect])

  return (
    <Ctx.Provider value={ctx}>
      <Box ref={box} sx={{ position: 'absolute', inset: 0, '& .react-flow': { '--xy-background-color': 'transparent', '--xy-background-color-default': 'transparent' } }}>
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes as any}
        edgeTypes={edgeTypes as any}
        onNodeClick={(_evt, n) => {
          if (n.type === 'frame') return
          if (n.type === 'folded') onSelect({ type: 'namespace', namespace: (n.data as { view: ViewNode }).view.folded!.namespace })
          else onSelect(sel === n.id ? null : { type: 'node', id: n.id })
        }}
        onEdgeClick={(_evt, e) => onSelect({ type: 'edge', id: e.id })}
        onPaneClick={() => onSelect(null)}
        nodesConnectable={false}
        fitView
        fitViewOptions={{ padding: 0.1, maxZoom: 1.2 }}
        minZoom={0.1}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        colorMode={theme.palette.mode}
      >
        <Background gap={20} size={0} />
        <Controls showInteractive={false} />
      </ReactFlow>
      </Box>
    </Ctx.Provider>
  )
}

/** Who talks to whom: namespaces as frames (or folded), workloads left to right in the direction of their traffic. */
export function TrafficGraph(props: TrafficGraphProps) {
  return (
    <ReactFlowProvider>
      <GraphInner {...props} />
    </ReactFlowProvider>
  )
}
