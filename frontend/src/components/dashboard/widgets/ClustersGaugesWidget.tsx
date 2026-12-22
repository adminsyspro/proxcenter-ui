'use client'

import React, { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Box, Checkbox, Chip, IconButton, ListItemText, Menu, MenuItem, Tooltip, Typography, useTheme } from '@mui/material'
import type { Theme } from '@mui/material'
import { AreaChart, Area, Tooltip as RTooltip } from 'recharts'
import ChartContainer from '@/components/ChartContainer'

import type { DashboardCluster, DashboardGuest, DashboardNode, WidgetComponentProps } from '../types'
import { groupOnlineNodes, loadNodeRrdSeries, mergeClusterSeries } from './nodeRrd'
import type { NodeSeriesByKey } from './nodeRrd'
import { getGaugeColor, getScoreColor } from './widgetFormat'
import { CpuRamTooltip, IoNetTooltip, LabeledGauge } from './WidgetParts'
import FloatingTooltip from './FloatingTooltip'

// ─── Cluster Card ────────────────────────────────────────────────────────────
interface ClusterCardProps {
  cluster: DashboardCluster
  clusterNodes: DashboardNode[]
  theme: Theme
  allTrends: NodeSeriesByKey
  vmList: DashboardGuest[]
  lxcList: DashboardGuest[]
}

function ClusterCard({ cluster, clusterNodes, theme, allTrends, vmList, lxcList }: ClusterCardProps) {
  const isDark = theme.palette.mode === 'dark'
  const onlineNodes = clusterNodes.filter(n => n.status === 'online')
  const totalNodes = clusterNodes.length

  const cpuPct = onlineNodes.length > 0
    ? Math.round(onlineNodes.reduce((s, n) => s + (n.cpuPct || 0), 0) / onlineNodes.length * 10) / 10 : 0

  const memPct = onlineNodes.length > 0
    ? Math.round(onlineNodes.reduce((s, n) => s + (n.memPct || 0), 0) / onlineNodes.length * 10) / 10 : 0

  const storageUsed = clusterNodes.reduce((s, n) => s + (n._storageUsed || 0), 0)
  const storageMax = clusterNodes.reduce((s, n) => s + (n._storageMax || 0), 0)
  const storagePct = storageMax > 0 ? Math.round((storageUsed / storageMax) * 1000) / 10 : 0

  const connId = cluster.id
  const vmsRunning = (vmList || []).filter(v => v.connId === connId && !v.template && v.status === 'running').length
  const lxcRunning = (lxcList || []).filter(v => v.connId === connId && !v.template && v.status === 'running').length

  let score = 100

  score -= (totalNodes - onlineNodes.length) * 20
  if (cpuPct > 90) score -= 15; else if (cpuPct > 80) score -= 8
  if (memPct > 90) score -= 15; else if (memPct > 80) score -= 8
  if (storagePct > 90) score -= 10; else if (storagePct > 80) score -= 5
  if (cluster.cephHealth === 'HEALTH_WARN') score -= 10
  else if (cluster.cephHealth === 'HEALTH_ERR') score -= 25
  if (cluster.quorum && !cluster.quorum.quorate) score -= 30
  score = Math.max(0, Math.min(100, score))
  const scoreColor = getScoreColor(score)

  const nodeKeys = onlineNodes.map(n => `${connId}:${n.node || n.name}`)
  const mergedTrends = mergeClusterSeries(nodeKeys, allTrends)
  const hasTrends = mergedTrends.length > 2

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
          <i className='ri-server-line' style={{ fontSize: '1.2857rem', opacity: 0.7 }} />
          <Box sx={{
            position: 'absolute', bottom: -1, right: -1, width: 7, height: 7, borderRadius: '50%',
            bgcolor: onlineNodes.length === totalNodes ? '#4caf50' : onlineNodes.length > 0 ? '#ff9800' : '#f44336',
            border: '1.5px solid', borderColor: isDark ? '#1e1e2d' : '#fff'
          }} />
        </Box>
        <Typography sx={{ fontSize: '0.8571rem', fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
          {cluster.name}
        </Typography>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <Typography sx={{ fontSize: '0.6429rem', opacity: 0.65, fontFamily: '"JetBrains Mono", monospace' }}>
            {onlineNodes.length}/{totalNodes}
          </Typography>
          <Box sx={{ px: 0.5, py: 0.15, borderRadius: 0.5, bgcolor: `${scoreColor}18`, color: scoreColor, fontSize: '0.6429rem', fontWeight: 800, fontFamily: '"JetBrains Mono", monospace', lineHeight: 1.4 }}>
            {score}
          </Box>
        </Box>
      </Box>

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
              <AreaChart data={mergedTrends} margin={{ top: 2, right: 2, left: 2, bottom: 2 }}>
                <RTooltip isAnimationActive={false} content={<FloatingTooltip><CpuRamTooltip isDark={isDark} /></FloatingTooltip>} wrapperStyle={{ backgroundColor: 'transparent', zIndex: 10 }} cursor={{ stroke: '#f97316', strokeWidth: 1, strokeDasharray: '3 3' }} />
                <Area type="monotone" dataKey="cpu" stroke={theme.palette.warning.main} fill={theme.palette.warning.main} fillOpacity={0.6} strokeWidth={1.2} dot={false} isAnimationActive={false} />
                <Area type="monotone" dataKey="ram" stroke={theme.palette.info.main} fill={theme.palette.info.main} fillOpacity={0.6} strokeWidth={1.2} dot={false} isAnimationActive={false} />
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
              <AreaChart data={mergedTrends} margin={{ top: 2, right: 2, left: 2, bottom: 2 }}>
                <RTooltip isAnimationActive={false} content={<FloatingTooltip><IoNetTooltip isDark={isDark} /></FloatingTooltip>} wrapperStyle={{ backgroundColor: 'transparent', zIndex: 10 }} cursor={{ stroke: '#ab47bc', strokeWidth: 1, strokeDasharray: '3 3' }} />
                <Area type="monotone" dataKey="netin" name="Net In" stroke="#4caf50" fill="#4caf50" fillOpacity={0.6} strokeWidth={1.2} dot={false} isAnimationActive={false} />
                <Area type="monotone" dataKey="netout" name="Net Out" stroke="#f97316" fill="#f97316" fillOpacity={0.6} strokeWidth={1.2} dot={false} isAnimationActive={false} />
              </AreaChart>
            </ChartContainer>
          ) : <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: 0.15 }}><Typography sx={{ fontSize: '0.6429rem' }}>...</Typography></Box>}
        </Box>
      </Box>

      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', opacity: 0.7 }}>
        <Typography sx={{ fontSize: '0.6429rem', fontFamily: '"JetBrains Mono", monospace' }}>
          {vmsRunning} VM{vmsRunning !== 1 ? 's' : ''} {lxcRunning} LXC
        </Typography>
        <Box sx={{ display: 'flex', gap: 0.75, alignItems: 'center' }}>
          {cluster.cephHealth && cluster.cephHealth !== 'UNKNOWN' && (() => {
            const cephColor = cluster.cephHealth === 'HEALTH_OK' ? '#4caf50' : cluster.cephHealth === 'HEALTH_WARN' ? '#ff9800' : '#f44336'

            
return (
              <span title={`Ceph: ${cluster.cephHealth}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'default' }}>
                <i className='ri-database-2-line' style={{ fontSize: '0.7857rem', color: cephColor }} />
                <span style={{ fontSize: '0.6429rem', fontFamily: '"JetBrains Mono", monospace', color: cephColor }}>
                  {cluster.cephHealth.replace('HEALTH_', '')}
                </span>
              </span>
            )
          })()}
          {cluster.quorum && cluster.quorum.expected_votes > 0 && (() => {
            const qColor = cluster.quorum.quorate ? '#4caf50' : '#f44336'

            
return (
              <span title={`Quorum: ${cluster.quorum.votes}/${cluster.quorum.expected_votes} votes${cluster.quorum.quorate ? '' : ' (NOT QUORATE)'}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'default' }}>
                <i className='ri-shield-check-line' style={{ fontSize: '0.7857rem', color: qColor }} />
                <span style={{ fontSize: '0.6429rem', fontFamily: '"JetBrains Mono", monospace', color: qColor }}>
                  {cluster.quorum.votes}/{cluster.quorum.expected_votes}
                </span>
              </span>
            )
          })()}
        </Box>
      </Box>
    </Box>
  )
}

// ─── Filter Selector ─────────────────────────────────────────────────────────
interface ClusterFilterProps {
  clusters: DashboardCluster[]
  selected: string[]
  onChange: (next: string[]) => void
}

function ClusterFilter({ clusters, selected, onChange }: ClusterFilterProps) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
  const t = useTranslations()
  const allSelected = !selected || selected.length === 0

  const handleToggle = (id: string) => {
    if (allSelected) {
      onChange([id])
    } else if (selected.includes(id)) {
      const next = selected.filter(k => k !== id)

      onChange(next.length === 0 ? [] : next)
    } else {
      onChange([...selected, id])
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
        {clusters.map(c => {
          const checked = allSelected || selected.includes(c.id)

          
return (
            <MenuItem key={c.id} dense onClick={() => handleToggle(c.id)}>
              <Checkbox size='small' checked={checked} sx={{ p: 0, mr: 1 }} />
              <ListItemText slotProps={{ primary: { sx: { fontSize: '0.8571rem' } } }}>{c.name}</ListItemText>
              <Typography sx={{ fontSize: '0.7143rem', opacity: 0.65, ml: 1 }}>{c.nodes}n</Typography>
            </MenuItem>
          )
        })}
      </Menu>
    </>
  )
}

// ─── Main Widget ─────────────────────────────────────────────────────────────
function ClustersGaugesWidget({ data, config, onUpdateSettings, timeRange }: WidgetComponentProps) {
  const t = useTranslations()
  const theme = useTheme()
  const allClusters = data?.clusters || []
  const nodes = data?.nodes || []
  const vmList = data?.vmList || []
  const lxcList = data?.lxcList || []
  const [trends, setTrends] = useState<NodeSeriesByKey>({})

  const selectedClusters = config?.settings?.selectedClusters || []

  const clusters = selectedClusters.length > 0
    ? allClusters.filter(c => selectedClusters.includes(c.id))
    : allClusters

  const handleFilterChange = (newSelected: string[]) => {
    if (onUpdateSettings) onUpdateSettings({ selectedClusters: newSelected })
  }

  // Only fetch RRD for nodes belonging to selected clusters
  const relevantNodes = selectedClusters.length > 0
    ? nodes.filter(n => selectedClusters.includes(n.connId) || (n.connectionId !== undefined && selectedClusters.includes(n.connectionId)))
    : nodes

  const nodesKey = relevantNodes.map(n => `${n.connId}:${n.node || n.name}`).join(',')

  useEffect(() => {
    if (!relevantNodes.length) return

    const grouped = groupOnlineNodes(relevantNodes)

    if (Object.keys(grouped).length === 0) return

    const controller = new AbortController()
    let cancelled = false

    void loadNodeRrdSeries(grouped, timeRange, controller.signal).then(map => {
      if (cancelled) return
      setTrends(map)
    })

    return () => { cancelled = true; controller.abort() }
  }, [nodesKey, timeRange]) // eslint-disable-line react-hooks/exhaustive-deps

  if (allClusters.length === 0) {
    return (
      <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Typography variant='caption' sx={{ opacity: 0.65 }}>{t('common.noData')}</Typography>
      </Box>
    )
  }

  return (
    <Box sx={{ height: '100%', position: 'relative' }}>
      <Box sx={{ position: 'absolute', top: 4, right: 4, zIndex: 5 }}>
        <ClusterFilter clusters={allClusters} selected={selectedClusters} onChange={handleFilterChange} />
      </Box>
      <Box sx={{
        height: '100%', overflow: 'auto',
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))',
        gap: 1, p: 0.5,
      }}>
        {clusters.map((cluster) => (
          <ClusterCard
            key={cluster.id}
            cluster={cluster}
            clusterNodes={nodes.filter(n => n.connId === cluster.id || n.connectionId === cluster.id)}
            theme={theme}
            allTrends={trends}
            vmList={vmList}
            lxcList={lxcList}
          />
        ))}
      </Box>
    </Box>
  )
}

export default React.memo(ClustersGaugesWidget)
