'use client'

import { useCallback, useEffect, useMemo } from 'react'

import {
  ReactFlow,
  Background,
  useReactFlow,
  type Node,
  type Edge,
  type NodeMouseHandler,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Box, CircularProgress, Typography, useTheme } from '@mui/material'
import { useTranslations } from 'next-intl'

import { flowTheme } from '@/lib/flow/canvas'
import { ClusterNode } from './nodes/ClusterNode'
import { HostNode } from './nodes/HostNode'
import { VmNode } from './nodes/VmNode'
import { VmSummaryNode } from './nodes/VmSummaryNode'
import { VlanGroupNode } from './nodes/VlanGroupNode'
import { VlanContainerNode } from './nodes/VlanContainerNode'
import { TagGroupNode } from './nodes/TagGroupNode'
import { ProxCenterNode } from './nodes/ProxCenterNode'
import { PbsServerNode } from './nodes/PbsServerNode'
import type { SelectedNodeInfo } from '../types'

const nodeTypes = {
  cluster: ClusterNode,
  host: HostNode,
  vm: VmNode,
  vmSummary: VmSummaryNode,
  vlanGroup: VlanGroupNode,
  vlanContainer: VlanContainerNode,
  tagGroup: TagGroupNode,
  proxcenter: ProxCenterNode,
  pbsServer: PbsServerNode,
}

interface TopologyCanvasProps {
  nodes: Node[]
  edges: Edge[]
  isLoading: boolean
  onNodeSelect: (node: SelectedNodeInfo | null) => void
}

export default function TopologyCanvas({ nodes, edges, isLoading, onNodeSelect }: TopologyCanvasProps) {
  const t = useTranslations('topology')
  const theme = useTheme()
  const { fitView } = useReactFlow()

  // Fit view when nodes change — zoom to a comfortable level for large infras
  useEffect(() => {
    if (nodes.length > 0) {
      const timer = setTimeout(() => {
        void fitView({ padding: '6.52%', duration: 300, maxZoom: 1 })
      }, 100)

      return () => clearTimeout(timer)
    }
  }, [nodes, fitView])

  const onNodeClick: NodeMouseHandler = useCallback(
    (_event, node) => {
      const nodeType = node.type as string

      if (nodeType === 'cluster' || nodeType === 'host' || nodeType === 'vm' || nodeType === 'vmSummary' || nodeType === 'vlanGroup' || nodeType === 'vlanContainer' || nodeType === 'tagGroup' || nodeType === 'proxcenter' || nodeType === 'pbsServer') {
        onNodeSelect({ type: nodeType, data: node.data as any })
      }
    },
    [onNodeSelect]
  )

  const onPaneClick = useCallback(() => {
    onNodeSelect(null)
  }, [onNodeSelect])

  const defaultEdgeOptions = useMemo(
    () => ({
      type: 'smoothstep',
    }),
    []
  )

  if (isLoading) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
        <CircularProgress size={32} />
      </Box>
    )
  }

  if (nodes.length === 0) {
    return (
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          gap: 1,
        }}
      >
        <i className='ri-mind-map' style={{ fontSize: 48, opacity: 0.3 }} />
        <Typography variant='h6' sx={{ color: 'text.secondary' }}>
          {t('noData')}
        </Typography>
        <Typography variant='body2' sx={{ color: 'text.secondary' }}>
          {t('noDataDesc')}
        </Typography>
      </Box>
    )
  }

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      onNodeClick={onNodeClick}
      onPaneClick={onPaneClick}
      defaultEdgeOptions={defaultEdgeOptions}
      fitView
      fitViewOptions={{ padding: '6.52%', maxZoom: 1 }}
      minZoom={0.05}
      maxZoom={2}
      proOptions={{ hideAttribution: true }}
      elevateEdgesOnSelect={false}
      {...flowTheme(theme.palette.mode)}
    >
      <Background gap={20} size={0} />
    </ReactFlow>
  )
}
