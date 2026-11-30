'use client'
import { memo, useEffect, useMemo, useState } from 'react'
import {
  Background, Controls, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useReactFlow,
  type Edge, type Node, type NodeProps,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Box, Typography, useTheme } from '@mui/material'
import { layoutGraph } from '@/app/(dashboard)/infrastructure/topology/lib/layoutGraph'
import type { TrafficEdge, TrafficNode } from '@/lib/k8s/traffic/model'
import { KindIcon } from '../KindIcon'
import { edgeWidth, nodeIcon, portsLabel } from './trafficUi'

const NODE_W = 230
const NODE_H = 54

interface CardData extends Record<string, unknown> {
  node: TrafficNode
  label: string
  caption?: string
  dimmed: boolean
  selected: boolean
  width: number
  height: number
}

const TrafficCard = memo(function TrafficCard({ data }: NodeProps<Node<CardData>>) {
  const { icon, iconImg } = nodeIcon(data.node)
  return (
    <Box
      sx={{
        width: NODE_W, height: NODE_H, px: 1.25, display: 'flex', alignItems: 'center', gap: 1,
        bgcolor: 'background.paper', border: '1px solid', borderColor: data.selected ? 'primary.main' : 'divider',
        borderRadius: 1, opacity: data.dimmed ? 0.35 : 1, cursor: 'pointer',
        '&:hover': { borderColor: 'primary.main' },
      }}
    >
      <Handle type="target" position={Position.Left} style={{ opacity: 0 }} isConnectable={false} />
      <KindIcon icon={icon} iconImg={iconImg} size={20} />
      <Box sx={{ minWidth: 0 }}>
        <Typography variant="body2" noWrap sx={{ fontWeight: 600, lineHeight: 1.3 }} title={data.label}>{data.label}</Typography>
        {data.caption && <Typography variant="caption" color="text.secondary" noWrap sx={{ display: 'block', lineHeight: 1.2 }}>{data.caption}</Typography>}
      </Box>
      <Handle type="source" position={Position.Right} style={{ opacity: 0 }} isConnectable={false} />
    </Box>
  )
})

const nodeTypes = { traffic: TrafficCard }

export interface TrafficGraphProps {
  nodes: TrafficNode[]
  edges: TrafficEdge[]
  labelOf: (n: TrafficNode) => string
  captionOf: (n: TrafficNode) => string | undefined
  onEdgeClick: (e: TrafficEdge) => void
}

function GraphInner({ nodes, edges, labelOf, captionOf, onEdgeClick }: TrafficGraphProps) {
  const theme = useTheme()
  const { fitView } = useReactFlow()
  const [selected, setSelected] = useState<string | null>(null)
  const max = useMemo(() => edges.reduce((m, e) => Math.max(m, e.flows), 0), [edges])

  // Layout only when the graph's shape changes, not on selection.
  const laidOut = useMemo(() => {
    const n: Node<CardData>[] = nodes.map(node => ({
      id: node.id, type: 'traffic', position: { x: 0, y: 0 },
      data: { node, label: labelOf(node), caption: captionOf(node), dimmed: false, selected: false, width: NODE_W, height: NODE_H },
    }))
    const e: Edge[] = edges.map(edge => ({ id: edge.id, source: edge.source, target: edge.target }))
    return layoutGraph(n, e, { rankdir: 'LR', nodesep: 24, ranksep: 140 }).nodes as Node<CardData>[]
  }, [nodes, edges, labelOf, captionOf])

  const linked = useMemo(() => {
    if (!selected) return null
    const ids = new Set([selected])
    for (const e of edges) if (e.source === selected || e.target === selected) { ids.add(e.source); ids.add(e.target) }
    return ids
  }, [selected, edges])

  const flowNodes = useMemo(
    () => laidOut.map(n => ({ ...n, data: { ...n.data, selected: n.id === selected, dimmed: !!linked && !linked.has(n.id) } })),
    [laidOut, selected, linked],
  )

  const flowEdges: Edge[] = useMemo(() => edges.map(e => {
    const color = e.dropped > 0 ? theme.palette.error.main : theme.palette.text.secondary
    const touches = !selected || e.source === selected || e.target === selected
    const width = edgeWidth(e.flows, max)
    return {
      id: e.id,
      source: e.source,
      target: e.target,
      // The dashes move along the flow's direction: traffic seen recently, not a static link.
      animated: e.dropped < e.flows,
      label: selected && touches ? portsLabel(e, 2) : undefined,
      labelStyle: { fontSize: 11, fill: theme.palette.text.secondary },
      labelBgStyle: { fill: theme.palette.background.paper },
      style: { stroke: color, strokeWidth: width, opacity: touches ? 0.9 : 0.12, cursor: 'pointer' },
      // The marker scales with the stroke and its head fills a quarter of its box: divided by the
      // stroke, every head is about 11 px long whatever the edge's width.
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 44 / width, height: 44 / width },
      data: { edge: e },
    }
  }), [edges, max, selected, theme])

  useEffect(() => {
    if (!laidOut.length) return
    const t = setTimeout(() => fitView({ padding: 0.12, duration: 300, maxZoom: 1.2 }), 80)
    return () => clearTimeout(t)
  }, [laidOut, fitView])

  return (
    <ReactFlow
      nodes={flowNodes}
      edges={flowEdges}
      nodeTypes={nodeTypes as any}
      onNodeClick={(_evt, n) => setSelected(s => (s === n.id ? null : n.id))}
      onEdgeClick={(_evt, e) => onEdgeClick((e.data as { edge: TrafficEdge }).edge)}
      onPaneClick={() => setSelected(null)}
      nodesConnectable={false}
      nodesDraggable
      fitView
      fitViewOptions={{ padding: 0.12, maxZoom: 1.2 }}
      minZoom={0.1}
      maxZoom={2}
      proOptions={{ hideAttribution: true }}
      colorMode={theme.palette.mode}
    >
      <Background gap={20} size={0} />
      <Controls showInteractive={false} />
    </ReactFlow>
  )
}

/** Who talks to whom: workloads left to right in the direction of their traffic, dropped traffic in red. */
export function TrafficGraph(props: TrafficGraphProps) {
  return (
    <ReactFlowProvider>
      <GraphInner {...props} />
    </ReactFlowProvider>
  )
}
