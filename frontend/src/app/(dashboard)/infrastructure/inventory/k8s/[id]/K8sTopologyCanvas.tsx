'use client'
import { useMemo, useCallback, useEffect, useRef, useState } from 'react'
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  Controls,
  MiniMap,
  useReactFlow,
  type Edge,
  type Node,
  type NodeMouseHandler,
} from '@xyflow/react'
import { Box, useTheme } from '@mui/material'
import '@xyflow/react/dist/style.css'
import { buildK8sTopologyGraph, type BuildGraphOptions } from '@/lib/k8s/buildK8sTopologyGraph'
import { flowTheme, moveDuration } from '@/lib/flow/canvas'
import type { K8sTopologyData, DetailRef } from '@/lib/k8s/topologyTypes'
import { AppGroupBox } from './topologyNodes/AppGroupBox'
import { ProxmoxHostBox } from './topologyNodes/ProxmoxHostBox'
import { WorkloadCard } from './topologyNodes/WorkloadCard'
import { K8sNodeCard } from './topologyNodes/K8sNodeCard'

const nodeTypes = {
  appGroup: AppGroupBox,
  proxmoxHost: ProxmoxHostBox,
  deployment: WorkloadCard,
  statefulset: WorkloadCard,
  daemonset: WorkloadCard,
  job: WorkloadCard,
  cronjob: WorkloadCard,
  replicaset: WorkloadCard,
  service: WorkloadCard,
  ingress: WorkloadCard,
  configmap: WorkloadCard,
  podGroup: WorkloadCard,
  pod: WorkloadCard,
  secret: WorkloadCard,
  pvc: WorkloadCard,
  pv: WorkloadCard,
  hpa: WorkloadCard,
  k8sNode: K8sNodeCard,
} as const

interface K8sTopologyCanvasProps {
  data: K8sTopologyData
  onDetailRef: (ref: DetailRef, kindStr: string) => void
  /** Frames, folding, infra region: passed to the graph builder. */
  buildOptions?: BuildGraphOptions
  /** Resources found by a search: the others are dimmed and the view frames these. */
  highlight?: Set<string> | null
  /** The view is framed again when this changes (data, grouping, mode), not on each fold. */
  fitKey?: string
  /** Edges (`source->target`) on the way in to a failing pod: drawn in the error colour. */
  troubleEdges?: Set<string>
}

const DIMMED = 0.2
/** The lowest zoom the view opens at: below it, the cards cannot be read. */
const READABLE_ZOOM = 0.8
const FRAME_MARGIN = 16
const WIDTH_STEP = 80

/** The box of top-level nodes from the sizes the layout gave them (they may not be measured yet). */
export function laidOutBounds(nodes: Node[]): { x: number; y: number; width: number; height: number } {
  if (nodes.length === 0) return { x: 0, y: 0, width: 0, height: 0 }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const n of nodes) {
    const d = n.data as { width?: number; height?: number }
    const w = d.width ?? Number(n.style?.width ?? 0)
    const h = d.height ?? Number(n.style?.height ?? 0)
    x0 = Math.min(x0, n.position.x)
    y0 = Math.min(y0, n.position.y)
    x1 = Math.max(x1, n.position.x + w)
    y1 = Math.max(y1, n.position.y + h)
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

function CanvasInner({ data, onDetailRef, buildOptions, highlight, fitKey, troubleEdges }: K8sTopologyCanvasProps) {
  const { fitView, getNodes, setViewport, getViewport } = useReactFlow()
  const theme = useTheme()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  // Rows of frames as wide as the visible canvas at a readable zoom.
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [measured, setMeasured] = useState(false)
  useEffect(() => {
    const el = box.current
    if (!el) return
    // Measured at once on mount, so the graph is laid out a single time at its real width.
    setWidth(Math.round(el.clientWidth / WIDTH_STEP) * WIDTH_STEP)
    setMeasured(true)
    if (typeof ResizeObserver === 'undefined') return
    // Rounded: a resize of a few pixels does not lay the whole graph out again.
    const ro = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width / WIDTH_STEP) * WIDTH_STEP))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // A frame unfolded or folded by a click on its header: the view follows it once it is laid out again.
  const followFrame = useRef<string | null>(null)
  const options = useMemo(() => (buildOptions?.onToggleGroup
    ? { ...buildOptions, onToggleGroup: (key: string) => { followFrame.current = `appGroup-${key}`; buildOptions.onToggleGroup!(key) } }
    : buildOptions), [buildOptions])

  // Laid out once the canvas is measured (no layout at a guessed width first).
  const { nodes: baseNodes, edges: baseEdges } = useMemo(
    () => (measured
      ? buildK8sTopologyGraph(data, { ...options, ...(width > 0 ? { maxRowWidth: Math.max(600, width / READABLE_ZOOM - 80) } : {}) })
      : { nodes: [], edges: [] }),
    [data, options, width, measured],
  )

  useEffect(() => {
    const id = followFrame.current
    if (!id) return
    followFrame.current = null
    const frame = baseNodes.find(n => n.id === id)
    if (!frame) return
    const t = setTimeout(() => {
      const zoom = Math.max(getViewport().zoom, READABLE_ZOOM)
      void setViewport({ x: FRAME_MARGIN - frame.position.x * zoom, y: FRAME_MARGIN - frame.position.y * zoom, zoom }, { duration: moveDuration(box.current, 300) })
    }, 60)
    return () => clearTimeout(t)
  }, [baseNodes, getViewport, setViewport])

  // A search dims what it did not find; frames stay as they are.
  const nodes: Node[] = useMemo(() => {
    if (!highlight) return baseNodes
    return baseNodes.map(n => (n.type === 'appGroup' || n.type === 'proxmoxHost' || highlight.has(n.id)
      ? n
      : { ...n, style: { ...n.style, opacity: DIMMED } }))
  }, [baseNodes, highlight])

  // Placement edges (podGroup -> k8s node) stay hidden until the pod group or
  // the node they touch is selected. A hovered resource puts its links forward.
  const edges: Edge[] = useMemo(
    () =>
      baseEdges.map((e) => {
        if (String(e.id).startsWith('placement-')) {
          const revealed = !!selectedId && (e.source === selectedId || e.target === selectedId)
          return { ...e, hidden: !revealed }
        }
        const trouble = troubleEdges?.has(`${e.source}->${e.target}`)
          ? { ...e, animated: true, style: { ...e.style, stroke: theme.palette.error.main, strokeWidth: 2 } }
          : e
        if (!hoveredId) return trouble
        const linked = e.source === hoveredId || e.target === hoveredId
        return linked
          ? { ...e, animated: true, style: { ...e.style, stroke: theme.palette.primary.main, strokeWidth: 2 } }
          : { ...trouble, style: { ...trouble.style, opacity: DIMMED } }
      }),
    [baseEdges, selectedId, hoveredId, troubleEdges, theme.palette.primary.main, theme.palette.error.main],
  )

  // Framed again on a new data set, grouping or mode only: folding a frame keeps the view.
  const hasNodes = baseNodes.length > 0
  // The open frames first: they hold what needs a look; at a zoom the cards can be read.
  useEffect(() => {
    if (!hasNodes) return
    const t = setTimeout(() => {
      const all = getNodes()
      const open = all.filter(n => n.type === 'appGroup' && !(n.data as { collapsed?: boolean }).collapsed)
      // Frames and hosts only: a card's position is relative to its frame.
      const target = open.length ? open : all.filter(n => !n.parentId)
      const bounds = laidOutBounds(target)
      const el = box.current
      const fits = !el || (el.clientWidth / bounds.width >= READABLE_ZOOM && el.clientHeight / bounds.height >= READABLE_ZOOM)
      if (fits) {
        void fitView({ nodes: target.map(n => ({ id: n.id })), padding: '4.55%', duration: moveDuration(el, 300), maxZoom: 1 })
        return
      }
      // Too large to read at once: start at the top left of what needs a look, at a readable zoom.
      void setViewport({ x: FRAME_MARGIN - bounds.x * READABLE_ZOOM, y: FRAME_MARGIN - bounds.y * READABLE_ZOOM, zoom: READABLE_ZOOM }, { duration: moveDuration(el, 300) })
    }, 120)
    return () => clearTimeout(t)
  }, [fitKey, hasNodes, fitView, getNodes, setViewport])

  useEffect(() => {
    if (!highlight || highlight.size === 0) return
    const t = setTimeout(() => {
      void fitView({ nodes: [...highlight].map(id => ({ id })), padding: '14.29%', duration: moveDuration(box.current, 300), maxZoom: 1 })
    }, 150)
    return () => clearTimeout(t)
  }, [highlight, fitView])

  const onNodeClick: NodeMouseHandler = useCallback(
    (_evt, node) => {
      // Select the node so its placement links (if any) reveal.
      setSelectedId(node.id)
      const nodeData = node.data as any
      if (nodeData.detailRef) {
        const ref = nodeData.detailRef as DetailRef
        // Use the detailRef's own kind (e.g. 'node', 'deployment') not the
        // node type string ('k8sNode', 'podGroup') which kindByApiKind won't resolve.
        onDetailRef(ref, ref.kind)
      }
    },
    [onDetailRef],
  )

  const onPaneClick = useCallback(() => setSelectedId(null), [])
  const onNodeMouseEnter: NodeMouseHandler = useCallback((_evt, node) => { if (node.type !== 'appGroup') setHoveredId(node.id) }, [])
  const onNodeMouseLeave = useCallback(() => setHoveredId(null), [])

  return (
    <Box
      ref={box}
      sx={{
        width: '100%',
        height: '100%',
        // The zoom buttons follow the theme (React Flow draws them white).
        '& .react-flow__controls': { boxShadow: 'none', border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden' },
        '& .react-flow__controls-button': {
          bgcolor: 'background.paper', color: 'text.primary', borderBottom: '1px solid', borderColor: 'divider',
          '&:hover': { bgcolor: 'action.hover', color: 'primary.main' },
          '&:last-child': { borderBottom: 'none' },
          '& svg': { fill: 'currentColor' },
        },
      }}
    >
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes as any}
      onNodeClick={onNodeClick}
      onNodeMouseEnter={onNodeMouseEnter}
      onNodeMouseLeave={onNodeMouseLeave}
      onPaneClick={onPaneClick}
      minZoom={0.05}
      maxZoom={3}
      proOptions={{ hideAttribution: true }}
      elevateEdgesOnSelect={false}
      {...flowTheme(theme.palette.mode)}
    >
      <Background gap={20} size={0} />
      <Controls showInteractive={false} />
      <MiniMap
        pannable
        zoomable
        bgColor={theme.palette.background.paper}
        maskColor={theme.palette.action.selected}
        nodeColor={n => (n.type === 'appGroup' ? 'transparent' : theme.palette.text.secondary)}
        nodeStrokeColor={n => (n.type === 'appGroup' ? theme.palette.text.disabled : 'transparent')}
        nodeStrokeWidth={2}
        style={{ border: `1px solid ${theme.palette.divider}` }}
      />
    </ReactFlow>
    </Box>
  )
}

export function K8sTopologyCanvas(props: K8sTopologyCanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  )
}
