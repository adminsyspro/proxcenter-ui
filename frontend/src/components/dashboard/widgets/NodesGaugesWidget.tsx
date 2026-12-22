'use client'

import React, { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Box, Checkbox, Chip, IconButton, ListItemText, Menu, MenuItem, Tooltip, Typography, useTheme } from '@mui/material'
import type { Theme } from '@mui/material'
import { AreaChart, Area, Tooltip as RTooltip } from 'recharts'
import ChartContainer from '@/components/ChartContainer'

import type { DashboardNode, WidgetComponentProps } from '../types'
import { groupOnlineNodes, loadNodeRrdSeries } from './nodeRrd'
import type { NodeSeriesByKey, NodeSeriesPoint } from './nodeRrd'
import { getGaugeColor, getScoreColor } from './widgetFormat'
import { CpuRamTooltip, IoNetTooltip, LabeledGauge } from './WidgetParts'
import FloatingTooltip from './FloatingTooltip'

// ─── Helpers ─────────────────────────────────────────────────────────────────
function formatBytes(bytes: number | undefined) {
  if (!bytes) return '0'
  const gb = bytes / (1024 * 1024 * 1024)

  if (gb >= 1024) return `${(gb / 1024).toFixed(1)}T`
  if (gb >= 1) return `${gb.toFixed(1)}G`
  
return `${(bytes / (1024 * 1024)).toFixed(0)}M`
}

function formatUptime(seconds: number | undefined) {
  if (!seconds) return '-'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)

  if (days > 0) return `${days}d ${hours}h`
  
return `${hours}h`
}

function computeNodeScore(node: DashboardNode) {
  let score = 100

  if (node.status !== 'online') return 0
  const cpu = node.cpuPct || 0
  const mem = node.memPct || 0

  if (cpu > 90) score -= 20; else if (cpu > 80) score -= 10; else if (cpu > 70) score -= 5
  if (mem > 90) score -= 20; else if (mem > 80) score -= 10; else if (mem > 70) score -= 5
  const storagePct = node._storageMax && node._storageMax > 0 ? ((node._storageUsed ?? Number.NaN) / node._storageMax) * 100 : 0

  if (storagePct > 90) score -= 15; else if (storagePct > 80) score -= 8
  
return Math.max(0, Math.min(100, score))
}

// ─── Node Card ───────────────────────────────────────────────────────────────
interface NodeCardProps {
  node: DashboardNode
  theme: Theme
  trends: NodeSeriesPoint[]
}

function NodeCard({ node, theme, trends }: NodeCardProps) {
  const cpuPct = node.cpuPct || 0
  const memPct = node.memPct || 0
  const storagePct = node._storageMax && node._storageMax > 0 ? Math.round(((node._storageUsed ?? Number.NaN) / node._storageMax) * 1000) / 10 : 0
  const isOnline = node.status === 'online'
  const score = computeNodeScore(node)
  const scoreColor = getScoreColor(score)
  const isDark = theme.palette.mode === 'dark'
  const hasTrends = trends && trends.length > 2

  return (
    <Box
      sx={{
        bgcolor: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)',
        border: '1px solid', borderColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
        borderRadius: 'var(--proxcenter-card-radius)', p: 1.5, display: 'flex', flexDirection: 'column', gap: 1,
        transition: 'box-shadow 0.2s ease, border-color 0.2s ease',
        '&:hover': { borderColor: isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.1)', boxShadow: isDark ? '0 2px 8px rgba(0,0,0,0.3)' : '0 2px 8px rgba(0,0,0,0.08)' },
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
        <Box sx={{ position: 'relative', width: 18, height: 18, flexShrink: 0 }}>
          <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={18} height={18} style={{ opacity: 0.8 }} />
          <Box sx={{ position: 'absolute', bottom: -1, right: -1, width: 7, height: 7, borderRadius: '50%', bgcolor: isOnline ? '#4caf50' : '#f44336', border: '1.5px solid', borderColor: isDark ? '#1e1e2d' : '#fff' }} />
        </Box>
        <Typography sx={{ fontSize: '0.8571rem', fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
          {node.name}
        </Typography>
        {isOnline && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
            <Typography sx={{ fontSize: '0.6429rem', opacity: 0.65, fontFamily: '"JetBrains Mono", monospace' }}>{formatUptime(node.uptime)}</Typography>
            <Box sx={{ px: 0.5, py: 0.15, borderRadius: 0.5, bgcolor: `${scoreColor}18`, color: scoreColor, fontSize: '0.6429rem', fontWeight: 800, fontFamily: '"JetBrains Mono", monospace', lineHeight: 1.4 }}>{score}</Box>
          </Box>
        )}
      </Box>

      {isOnline ? (
        <>
          <Box sx={{ display: 'flex', justifyContent: 'space-around' }}>
            <LabeledGauge value={cpuPct} label="CPU" color={getGaugeColor(cpuPct)} isDark={isDark} />
            <LabeledGauge value={memPct} label="RAM" color={getGaugeColor(memPct)} isDark={isDark} />
            <LabeledGauge value={storagePct} label="DISK" color={getGaugeColor(storagePct)} isDark={isDark} />
          </Box>

          <Box>
            <Typography sx={{ fontSize: '0.6429rem', opacity: 0.6, fontWeight: 700, textTransform: 'uppercase', mb: 0.25 }}>CPU / RAM</Typography>
            <Box sx={{ height: 40, width: '100%' }}>
              {hasTrends ? (
                <ChartContainer>
                  <AreaChart data={trends} margin={{ top: 2, right: 2, left: 2, bottom: 2 }}>
                    <RTooltip isAnimationActive={false} content={<FloatingTooltip><CpuRamTooltip isDark={isDark} /></FloatingTooltip>} wrapperStyle={{ backgroundColor: 'transparent', zIndex: 10 }} cursor={{ stroke: '#f97316', strokeWidth: 1, strokeDasharray: '3 3' }} />
                    <Area type="monotone" dataKey="cpu" stroke="#f97316" fill="#f97316" fillOpacity={0.6} strokeWidth={1.2} dot={false} isAnimationActive={false} />
                    <Area type="monotone" dataKey="ram" stroke="#3b82f6" fill="#3b82f6" fillOpacity={0.6} strokeWidth={1.2} dot={false} isAnimationActive={false} />
                  </AreaChart>
                </ChartContainer>
              ) : <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: 0.15 }}><Typography sx={{ fontSize: '0.6429rem' }}>...</Typography></Box>}
            </Box>
          </Box>

          <Box>
            <Typography sx={{ fontSize: '0.6429rem', opacity: 0.6, fontWeight: 700, textTransform: 'uppercase', mb: 0.25 }}>IO / NET</Typography>
            <Box sx={{ height: 40, width: '100%' }}>
              {hasTrends ? (
                <ChartContainer>
                  <AreaChart data={trends} margin={{ top: 2, right: 2, left: 2, bottom: 2 }}>
                    <RTooltip isAnimationActive={false} content={<FloatingTooltip><IoNetTooltip isDark={isDark} /></FloatingTooltip>} wrapperStyle={{ backgroundColor: 'transparent', zIndex: 10 }} cursor={{ stroke: '#ab47bc', strokeWidth: 1, strokeDasharray: '3 3' }} />
                    <Area type="monotone" dataKey="netin" name="Net In" stroke="#4caf50" fill="#4caf50" fillOpacity={0.6} strokeWidth={1.2} dot={false} isAnimationActive={false} />
                    <Area type="monotone" dataKey="netout" name="Net Out" stroke="#f97316" fill="#f97316" fillOpacity={0.6} strokeWidth={1.2} dot={false} isAnimationActive={false} />
                  </AreaChart>
                </ChartContainer>
              ) : <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: 0.15 }}><Typography sx={{ fontSize: '0.6429rem' }}>...</Typography></Box>}
            </Box>
          </Box>

          <Box sx={{ display: 'flex', justifyContent: 'space-between', opacity: 0.65 }}>
            <Typography sx={{ fontSize: '0.6429rem', fontFamily: '"JetBrains Mono", monospace' }}>{node._cpuCores || '-'}c</Typography>
            <Typography sx={{ fontSize: '0.6429rem', fontFamily: '"JetBrains Mono", monospace' }}>{formatBytes(node._memMax)}</Typography>
            <Typography sx={{ fontSize: '0.6429rem', fontFamily: '"JetBrains Mono", monospace' }}>{formatBytes(node._storageMax)}</Typography>
          </Box>
        </>
      ) : (
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', py: 3 }}>
          <Typography variant='caption' sx={{ color: 'error.main', fontWeight: 700, fontSize: '0.7857rem' }}>OFFLINE</Typography>
        </Box>
      )}
    </Box>
  )
}

// ─── Filter Selector ─────────────────────────────────────────────────────────
interface NodeFilterProps {
  nodes: DashboardNode[]
  selected: string[]
  onChange: (next: string[]) => void
}

function NodeFilter({ nodes, selected, onChange }: NodeFilterProps) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
  const t = useTranslations()
  const allSelected = !selected || selected.length === 0

  const handleToggle = (nodeKey: string) => {
    if (allSelected) {
      // First click from "all" -> select only this one
      onChange([nodeKey])
    } else if (selected.includes(nodeKey)) {
      const next = selected.filter(k => k !== nodeKey)

      onChange(next.length === 0 ? [] : next) // empty = all
    } else {
      onChange([...selected, nodeKey])
    }
  }

  return (
    <>
      <Tooltip title={t('common.filter')}>
        <IconButton size='small' onClick={(e) => { e.stopPropagation(); setAnchorEl(e.currentTarget) }} sx={{ p: 0.25 }}>
          <i className='ri-filter-3-line' style={{ fontSize: '1rem', opacity: allSelected ? 0.4 : 1 }} />
        </IconButton>
      </Tooltip>
      {allSelected ? null : (
        <Chip label={selected.length} size='small' sx={{ height: 16, fontSize: '0.6429rem', ml: -0.25 }} />
      )}
      <Menu anchorEl={anchorEl} open={Boolean(anchorEl)} onClose={() => setAnchorEl(null)} slotProps={{ paper: { sx: { maxHeight: 300 } } }}>
        <MenuItem dense onClick={() => { onChange([]); setAnchorEl(null) }}>
          <Checkbox size='small' checked={allSelected} sx={{ p: 0, mr: 1 }} />
          <ListItemText slotProps={{ primary: { sx: { fontSize: '0.8571rem' } } }}>{t('common.all')}</ListItemText>
        </MenuItem>
        {nodes.map(n => {
          const key = `${n.connId}:${n.node || n.name}`
          const checked = allSelected || selected.includes(key)

          
return (
            <MenuItem key={key} dense onClick={() => handleToggle(key)}>
              <Checkbox size='small' checked={checked} sx={{ p: 0, mr: 1 }} />
              <Box sx={{ width: 6, height: 6, borderRadius: '50%', bgcolor: n.status === 'online' ? '#4caf50' : '#f44336', mr: 0.75 }} />
              <ListItemText slotProps={{ primary: { sx: { fontSize: '0.8571rem' } } }}>{n.name}</ListItemText>
              <Typography sx={{ fontSize: '0.7143rem', opacity: 0.65, ml: 1 }}>{n.connection}</Typography>
            </MenuItem>
          )
        })}
      </Menu>
    </>
  )
}

// ─── Main Widget ─────────────────────────────────────────────────────────────
function NodesGaugesWidget({ data, config, onUpdateSettings, timeRange }: WidgetComponentProps) {
  const t = useTranslations()
  const theme = useTheme()
  const allNodes = data?.nodes || []
  const [trends, setTrends] = useState<NodeSeriesByKey>({})

  // Selected nodes from settings (empty = all)
  const selectedNodes = config?.settings?.selectedNodes || []

  // Filter nodes
  const nodes = selectedNodes.length > 0
    ? allNodes.filter(n => selectedNodes.includes(`${n.connId}:${n.node || n.name}`))
    : allNodes

  const handleFilterChange = (newSelected: string[]) => {
    if (onUpdateSettings) onUpdateSettings({ selectedNodes: newSelected })
  }

  // Stable key for fetch dependency
  const nodesKey = nodes.map(n => `${n.connId}:${n.node || n.name}`).join(',')

  useEffect(() => {
    if (!nodes.length) return

    const grouped = groupOnlineNodes(nodes)

    if (Object.keys(grouped).length === 0) return

    const controller = new AbortController()
    let cancelled = false

    void loadNodeRrdSeries(grouped, timeRange, controller.signal).then(map => {
      if (cancelled) return
      setTrends(map)
    })

    return () => { cancelled = true; controller.abort() }
  }, [nodesKey, timeRange]) // eslint-disable-line react-hooks/exhaustive-deps

  if (allNodes.length === 0) {
    return (
      <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Typography variant='caption' sx={{ opacity: 0.65 }}>{t('common.noData')}</Typography>
      </Box>
    )
  }

  return (
    <Box sx={{ height: '100%', position: 'relative' }}>
      <Box sx={{ position: 'absolute', top: 4, right: 4, zIndex: 5 }}>
        <NodeFilter nodes={allNodes} selected={selectedNodes} onChange={handleFilterChange} />
      </Box>
      <Box sx={{
        height: '100%', overflow: 'auto',
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))',
        gap: 1, p: 0.5,
      }}>
        {nodes.map((node) => (
          <NodeCard
            key={`${node.connId}-${node.node}`}
            node={node}
            theme={theme}
            trends={trends[`${node.connId}:${node.node || node.name}`] || []}
          />
        ))}
      </Box>
    </Box>
  )
}

export default React.memo(NodesGaugesWidget)
