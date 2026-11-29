'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { paletteColor } from '@/utils/paletteColor'
import { useTranslations } from 'next-intl'
import useSWR from 'swr'

import {
  Box,
  Card,
  CardContent,
  CircularProgress,
  IconButton,
  LinearProgress,
  Skeleton,
  Stack,
  Tooltip as MuiTooltip,
  Typography,
  alpha,
  useTheme,
} from '@mui/material'

const PlayArrowIcon = (props: any) => <i className="ri-play-fill" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const StopIcon = (props: any) => <i className="ri-stop-fill" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const PowerSettingsNewIcon = (props: any) => <i className="ri-shut-down-line" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const MoveUpIcon = (props: any) => <i className="ri-upload-2-line" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />

import { useLicense } from '@/contexts/LicenseContext'
import { useDRSStatus, useDRSMetrics } from '@/hooks/useDRS'
import { useRBAC } from '@/contexts/RBACContext'
import { computeDrsHealthScore } from '@/lib/utils/drs-health'
import { AreaChart, Area, XAxis, YAxis, Tooltip as RechartsTooltip, CartesianGrid } from 'recharts'
import ChartContainer from '@/components/ChartContainer'
import { BulkAction } from '@/components/NodesTable'
import { VmRow, TrendPoint } from '@/components/VmsTable'
import { AllVmItem, HostItem } from './InventoryTree'
import type { InventorySelection } from './types'
import { fetchRrdBatch, buildSeriesFromRrd, formatRrdTick, formatRrdTooltipTs, formatBps } from './helpers'
import MetricsRangeSelector, { type MetricsRangeValue } from '@/components/metrics/MetricsRangeSelector'
import type { RrdWindow } from '@/lib/metrics/rrdRange'
import { useResourceData } from '../resources/hooks/useResourceData'
import { calculateImprovedPredictions } from '../resources/algorithms/improvedPrediction'
import { calculateHealthScoreWithDetails } from '../resources/algorithms/healthScore'
import type { PredictiveAlert } from '../resources/types'
import AlertsDrillDownDialog from './AlertsDrillDownDialog'

function RootInventoryView({
  allVms,
  hosts,
  pbsServers,
  onVmClick,
  onVmAction,
  onMigrate,
  onNodeClick,
  onSelect,
  favorites,
  onToggleFavorite,
  migratingVmIds,
  onLoadTrendsBatch,
  showIpSnap,
  ipSnapLoading,
  onLoadIpSnap,
  onCreateVm,
  onCreateLxc,
  onBulkAction,
  clusterStorages = [],
  externalHypervisors = [],
}: {
  allVms: AllVmItem[]
  hosts: HostItem[]
  pbsServers?: { connId: string; name: string; status: string; backupCount: number }[]
  onVmClick: (vm: VmRow) => void
  onVmAction: (vm: VmRow, action: any) => void
  onMigrate: (vm: { connId: string; node: string; type: string; vmid: string | number; name: string }) => void
  onNodeClick: (connId: string, node: string) => void
  onSelect?: (sel: InventorySelection) => void
  favorites?: Set<string>
  onToggleFavorite?: (vm: { id: string; connId: string; node: string; type: string; vmid: string | number; name?: string }) => void
  migratingVmIds?: Set<string>
  onLoadTrendsBatch?: (vms: VmRow[]) => Promise<Record<string, TrendPoint[]>>
  showIpSnap?: boolean
  ipSnapLoading?: boolean
  onLoadIpSnap?: (vms: VmRow[]) => void
  onCreateVm?: () => void
  onCreateLxc?: () => void
  onBulkAction?: (host: HostItem, action: BulkAction) => void
  clusterStorages?: import('./InventoryTree').TreeClusterStorage[]
  externalHypervisors?: { id: string; name: string; type: string; vms?: { vmid: string; name: string; status: string }[] }[]
}) {
  const t = useTranslations()
  const theme = useTheme()

  // DRS data (Enterprise only, and provider-level perm)
  const { isEnterprise } = useLicense()
  const { hasPermission } = useRBAC()
  const drsEnabled = isEnterprise && hasPermission('automation.view')
  const { data: drsStatus } = useDRSStatus(drsEnabled)
  const { data: drsMetrics } = useDRSMetrics(drsEnabled)

  // Resource data for health banner
  const { kpis, trends, loading: resourceLoading } = useResourceData()

  // Predictive alerts
  const predictiveAlerts = useMemo(() => {
    if (!kpis || !trends || trends.length === 0) return [] as PredictiveAlert[]
    const { alerts } = calculateImprovedPredictions(kpis, trends)
    return alerts
  }, [kpis, trends])

  // Real alerts from orchestrator
  const fetcher = (url: string) => fetch(url).then(r => r.json())
  const { data: activeAlertsData } = useSWR('/api/v1/orchestrator/alerts/active', fetcher, { refreshInterval: 30000 })
  const activeAlerts = useMemo(() => {
    const raw = activeAlertsData?.data || activeAlertsData || []
    return Array.isArray(raw) ? raw : []
  }, [activeAlertsData])

  const [alertsDialogOpen, setAlertsDialogOpen] = useState(false)

  // Health score (includes real alerts from orchestrator)
  const { healthScore, healthBreakdown } = useMemo(() => {
    if (!kpis) return { healthScore: null, healthBreakdown: null }
    const realCriticals = activeAlerts.filter((a: any) => a.severity === 'critical' || a.severity === 'high').length
    const realWarnings = activeAlerts.filter((a: any) => a.severity === 'warning' || a.severity === 'medium').length
    const result = calculateHealthScoreWithDetails(kpis, predictiveAlerts, undefined, { critical: realCriticals, warning: realWarnings })
    return { healthScore: result.score, healthBreakdown: result.breakdown }
  }, [kpis, predictiveAlerts, activeAlerts])

  // Resource percentages for bars
  const cpuPct = kpis ? kpis.cpu.used : 0
  const ramPct = kpis ? kpis.ram.used : 0
  const storePct = kpis && kpis.storage.total > 0 ? (kpis.storage.used / kpis.storage.total) * 100 : 0

  // Health score display
  const scoreColor = healthScore === null ? theme.palette.text.disabled
    : healthScore >= 80 ? theme.palette.success.main
    : healthScore >= 60 ? theme.palette.warning.main
    : healthScore >= 40 ? '#f97316'
    : theme.palette.error.main

  const scoreLabel = healthScore === null ? t('resources.calculating', { defaultMessage: 'Calculating…' })
    : healthScore >= 80 ? t('resources.scoreExcellent')
    : healthScore >= 60 ? t('resources.scoreGood')
    : healthScore >= 40 ? t('resources.scoreMonitoring')
    : t('resources.critical')

  const scoreCircumference = 2 * Math.PI * 14
  const scoreDashLen = ((healthScore ?? 0) / 100) * scoreCircumference

  // Translate breakdown reasons (same logic as Resources page GlobalHealthScore)
  const trReason = (reason: string) => reason
    .replaceAll("(critical)", `(${t('resources.critical')})`)
    .replaceAll("(warning)", `(${t('resources.attention')})`)
    .replaceAll("(underused)", `(${t('resources.underused')})`)
    .replaceAll("(excellent)", `(${t('resources.scoreExcellent')})`)
    .replaceAll("(good)", `(${t('resources.scoreGood')})`)
    .replace(/^No alerts$/, t('resources.noAlerts'))
    .replace(/(?<!\d)(\d+) critical/, `$1 ${t('resources.critical')}`)
    .replace(/(?<!\d)(\d+) warning/, `$1 ${t('resources.attention')}`)

  // Build score tooltip rows from breakdown
  const scoreTooltipRows = useMemo(() => {
    if (!healthBreakdown) return null
    return [
      { label: 'CPU', reason: healthBreakdown.cpu.reason, penalty: healthBreakdown.cpu.penalty },
      { label: 'RAM', reason: healthBreakdown.ram.reason, penalty: healthBreakdown.ram.penalty },
      { label: t('resources.storageLabel'), reason: healthBreakdown.storage.reason, penalty: healthBreakdown.storage.penalty },
      { label: t('resources.alerts'), reason: healthBreakdown.alerts.reason, penalty: healthBreakdown.alerts.penalty },
      { label: t('resources.efficiency'), reason: healthBreakdown.efficiency.reason, penalty: healthBreakdown.efficiency.penalty },
    ]
  }, [healthBreakdown, t])

  // Grouper les VMs par cluster (connexion)
  const clusters = useMemo(() => {
    const map = new Map<string, { connId: string; connName: string; vms: AllVmItem[] }>()
    
    allVms.forEach(vm => {
      if (!map.has(vm.connId)) {
        map.set(vm.connId, { connId: vm.connId, connName: vm.connName, vms: [] })
      }
      map.get(vm.connId)!.vms.push(vm)
    })
    
    return Array.from(map.values()).sort((a, b) => a.connName.localeCompare(b.connName))
  }, [allVms])

  // État pour sections collapsed - par défaut tout est replié (on stocke les IDs dépliés, pas repliés)
  const [expandedClusters, setExpandedClusters] = useState<Set<string>>(new Set())
  const [expandedHosts, setExpandedHosts] = useState<Set<string>>(new Set())
  const [isHydrated, setIsHydrated] = useState(false)

  // Hydrate from localStorage
  useEffect(() => {
    try {
      const savedClusters = localStorage.getItem('rootViewExpandedClusters')
      if (savedClusters) setExpandedClusters(new Set(JSON.parse(savedClusters)))
      const savedHosts = localStorage.getItem('rootViewExpandedHosts')
      if (savedHosts) setExpandedHosts(new Set(JSON.parse(savedHosts)))
    } catch {}
    setIsHydrated(true)
  }, [])

  // Persist
  useEffect(() => {
    if (isHydrated) localStorage.setItem('rootViewExpandedClusters', JSON.stringify([...expandedClusters]))
  }, [expandedClusters, isHydrated])

  useEffect(() => {
    if (isHydrated) localStorage.setItem('rootViewExpandedHosts', JSON.stringify([...expandedHosts]))
  }, [expandedHosts, isHydrated])

  // Context menu state for host bulk actions
  const [hostContextMenu, setHostContextMenu] = useState<{
    mouseX: number
    mouseY: number
    host: HostItem
    isCluster: boolean
  } | null>(null)


  const handleCloseHostContextMenu = useCallback(() => {
    setHostContextMenu(null)
  }, [])


  // Wrapper pour onToggleFavorite qui passe le VmRow directement
  
  // Helper pour calculer les stats CPU/RAM d'un groupe de VMs
  
  // Compter les VMs par statut
  const vmStats = useMemo(() => {
    const running = allVms.filter(vm => vm.status === 'running').length
    const stopped = allVms.filter(vm => vm.status === 'stopped').length
    const other = allVms.length - running - stopped
    return { running, stopped, other, total: allVms.length }
  }, [allVms])
  
  // VM type split (QEMU vs LXC)

  // Top 3 consumers (running VMs by CPU or RAM)

  // DRS health score averaged across clusters
  const drsHealthScore = useMemo(() => {
    if (!drsMetrics) return null
    const clusters = Object.values(drsMetrics) as any[]
    if (clusters.length === 0) return null
    let total = 0
    for (const cluster of clusters) {
      const breakdown = computeDrsHealthScore(cluster.summary, cluster.nodes)
      total += breakdown.score
    }
    return Math.round(total / clusters.length)
  }, [drsMetrics])

  // Per-node RRD graphs for infrastructure overview
  const [infraRrdTf, setInfraRrdTf] = useState<'hour' | 'day' | 'week' | 'month' | 'year'>('hour')

  // Custom window: `infraRrdTf` keeps naming the archive behind it, so the
  // axis formatters and the gap detection below stay right (#955).
  const [infraRrdWindow, setInfraRrdWindow] = useState<RrdWindow | null>(null)

  const onInfraRrdRangeChange = useCallback((value: MetricsRangeValue) => {
    setInfraRrdTf(value.timeframe)
    setInfraRrdWindow(value.window)
  }, [])
  const [, setInfraRrdPerNode] = useState<Record<string, any[]>>({})
  const [infraRrdNodeNames, setInfraRrdNodeNames] = useState<string[]>([])
  const [infraRrdSeries, setInfraRrdSeries] = useState<any[]>([])
  const [infraRrdLoading, setInfraRrdLoading] = useState(false)
  const [infraRrdHiddenNodes, setInfraRrdHiddenNodes] = useState<Set<string>>(new Set())
  const [expandedGraph, setExpandedGraph] = useState<string | null>(null)
  const [infraRrdRefreshTick, setInfraRrdRefreshTick] = useState(0)


  const infraNodeColors = useMemo(() => {
    const palette = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899', '#14b8a6', '#f97316', '#6366f1']
    const map: Record<string, string> = {}
    infraRrdNodeNames.forEach((name, i) => { map[name] = palette[i % palette.length] })
    return map
  }, [infraRrdNodeNames])

  // Stable key: only re-fetch RRD when the actual node list changes, not on every hosts reference update
  // Debounced to avoid multiple fetch cycles during progressive SSE inventory loading
  const hostsRef = useRef(hosts)
  hostsRef.current = hosts
  const rawInfraRrdNodesKey = useMemo(() => {
    return hosts.map(h => `${h.connId}|${h.node}`).sort((a, b) => a.localeCompare(b)).join(',')
  }, [hosts])
  const [infraRrdNodesKey, setInfraRrdNodesKey] = useState(rawInfraRrdNodesKey)
  useEffect(() => {
    if (rawInfraRrdNodesKey === infraRrdNodesKey) return
    // console.log(`[infra-rrd] Debounce: hosts changed (${hosts.length} hosts), waiting 1s...`)
    const timer = setTimeout(() => {
      // console.log(`[infra-rrd] Debounce: committed (${hosts.length} hosts)`)
      setInfraRrdNodesKey(rawInfraRrdNodesKey)
    }, 1000)
    return () => clearTimeout(timer)
  }, [rawInfraRrdNodesKey])

  useEffect(() => {
    const currentHosts = hostsRef.current
    if (currentHosts.length === 0) return
    const abortController = new AbortController()
    const isAutoRefresh = infraRrdRefreshTick > 0 && infraRrdSeries.length > 0
    if (!isAutoRefresh) setInfraRrdLoading(true)

    // console.log(`[infra-rrd] Starting RRD fetch for ${currentHosts.length} hosts, timeframe=${infraRrdTf}`)
    // console.log(`[infra-rrd] Hosts:`, currentHosts.map(h => `${h.node} (connId=${h.connId})`))
    // console.log(`[infra-rrd] Debounced key: ${infraRrdNodesKey.length > 80 ? infraRrdNodesKey.substring(0, 80) + '...' : infraRrdNodesKey}`)

    void (async () => {
      const perNode: Record<string, any[]> = {}

      // Group hosts by connection for batch RRD fetches (1 request per connection instead of 1 per node)
      const byConn = new Map<string, { connId: string; nodes: string[] }>()
      for (const host of currentHosts) {
        if (!byConn.has(host.connId)) byConn.set(host.connId, { connId: host.connId, nodes: [] })
        byConn.get(host.connId)!.nodes.push(host.node)
      }

      await Promise.allSettled(
        Array.from(byConn.values()).map(async ({ connId, nodes }) => {
          const paths = nodes.map(n => `/nodes/${n}`)
          const batchResult = await fetchRrdBatch(connId, paths, infraRrdTf, abortController.signal, infraRrdWindow)
          if (abortController.signal.aborted) return
          for (const node of nodes) {
            const raw = batchResult.get(`/nodes/${node}`) || []
            perNode[node] = buildSeriesFromRrd(raw)
          }
        })
      )
      if (abortController.signal.aborted) {
        // console.log(`[infra-rrd] Aborted (stale effect)`)
        return
      }

      const nodeNames = Object.keys(perNode).sort((a, b) => a.localeCompare(b))
      // console.log(`[infra-rrd] Done: ${nodeNames.length}/${currentHosts.length} OK, failed=[${failed.join(', ')}]`)

      setInfraRrdPerNode(perNode)
      setInfraRrdNodeNames(nodeNames)

      // Snap timestamps to a common grid so data from different clusters aligns
      const resolutionMs: Record<string, number> = {
        hour: 60_000, day: 1_800_000, week: 10_800_000, month: 43_200_000, year: 604_800_000,
      }
      const snapRes = resolutionMs[infraRrdTf] || 60_000

      // Merge into unified time series with per-node keys
      const timeMap = new Map<number, Record<string, number>>()
      for (const [nodeName, series] of Object.entries(perNode)) {
        for (const point of series) {
          if (!point.t) continue
          const snapped = Math.round(point.t / snapRes) * snapRes
          if (!timeMap.has(snapped)) timeMap.set(snapped, { t: snapped })
          const entry = timeMap.get(snapped)!
          if (point.cpuPct != null) entry[`cpu_${nodeName}`] = point.cpuPct
          if (point.ramPct != null) entry[`ram_${nodeName}`] = point.ramPct
          if (point.netInBps != null) entry[`netIn_${nodeName}`] = point.netInBps
          if (point.netOutBps != null) entry[`netOut_${nodeName}`] = point.netOutBps
          if (point.loadAvg != null) entry[`load_${nodeName}`] = point.loadAvg
        }
      }

      const merged = Array.from(timeMap.values()).sort((a, b) => a.t - b.t)

      // Fill gaps: PVE 8 vs 9 return different point counts for the same timeframe,
      // causing gaps where some nodes have no data at certain time slots.
      // Forward-fill then backward-fill to cover both trailing and leading gaps.
      const keys = nodeNames.flatMap(name => ['cpu_', 'ram_', 'netIn_', 'netOut_', 'load_'].map(p => `${p}${name}`))
      // Forward-fill: propagate last known value
      const lastKnown: Record<string, number> = {}
      for (const slot of merged) {
        for (const key of keys) {
          if (slot[key] != null) {
            lastKnown[key] = slot[key]
          } else if (lastKnown[key] != null) {
            slot[key] = lastKnown[key]
          }
        }
      }
      // Backward-fill: fill leading gaps with the first known value
      const firstKnown: Record<string, number> = {}
      for (let i = merged.length - 1; i >= 0; i--) {
        const slot = merged[i]
        for (const key of keys) {
          if (slot[key] != null) {
            firstKnown[key] = slot[key]
          } else if (firstKnown[key] != null) {
            slot[key] = firstKnown[key]
          }
        }
      }

      // console.log(`[infra-rrd] Merged: ${merged.length} time slots, ${nodeNames.length} nodes (gap-filled)`)

      setInfraRrdSeries(merged)
      setInfraRrdLoading(false)
    })()

    return () => { abortController.abort() }
  }, [infraRrdNodesKey, infraRrdTf, infraRrdRefreshTick, infraRrdWindow])

  // Auto-refresh RRD data every 30s
  useEffect(() => {
    if (infraRrdSeries.length === 0) return
    const iv = setInterval(() => {
      setInfraRrdRefreshTick(prev => prev + 1)
    }, 30_000)
    return () => clearInterval(iv)
  }, [infraRrdSeries.length > 0])

  
  
  // Expand/Collapse all
  

  
  // Composant mini barre de progression avec gradient
  const MINI_GRADIENT = 'linear-gradient(90deg, #22c55e 0%, #eab308 50%, #ef4444 100%)'


  return (
    <Box sx={{ height: '100%', overflow: 'auto', p: 2.5 }}>
      {/* Health Banner */}
      <Card variant="outlined" sx={{ mb: 2 }}>
        <CardContent sx={{ py: 2, '&:last-child': { pb: 2 } }}>
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr auto' }, gap: 3 }}>
            {/* Left: Score + Counters */}
            <Stack direction="row" alignItems="center" spacing={2.5}>
              {/* Score Ring */}
              {resourceLoading && !kpis ? (
                <Skeleton variant="circular" width={64} height={64} sx={{ flexShrink: 0 }} />
              ) : (
                <MuiTooltip
                  title={scoreTooltipRows ? (
                    <Box sx={{ fontSize: '0.75rem', py: 0.5 }}>
                      <Typography variant="caption" sx={{ fontWeight: 700, display: 'block', mb: 0.75 }}>{t('resources.scoreCalculation')}</Typography>
                      {scoreTooltipRows.map(row => (
                        <Box key={row.label} sx={{ display: 'flex', justifyContent: 'space-between', gap: 2, py: 0.25 }}>
                          <span>{row.label}: {trReason(row.reason)}</span>
                          <span style={{ fontWeight: 700, opacity: 0.8 }}>
                            {row.penalty === 0 ? 'OK' : row.penalty > 0 ? `+${row.penalty}` : row.penalty}
                          </span>
                        </Box>
                      ))}
                    </Box>
                  ) : ''}
                  arrow
                  placement="bottom"
                >
                  <Box sx={{ position: 'relative', width: 64, height: 64, flexShrink: 0, cursor: 'help' }}>
                    <svg aria-hidden="true" viewBox="0 0 36 36" style={{ width: '100%', height: '100%', transform: 'rotate(-90deg)' }}>
                      <circle cx="18" cy="18" r="14" fill="none" stroke={theme.palette.divider} strokeWidth="2.5" opacity={0.3} />
                      <circle cx="18" cy="18" r="14" fill="none" stroke={scoreColor} strokeWidth="2.5"
                        strokeDasharray={`${scoreDashLen} ${scoreCircumference}`} strokeLinecap="round"
                        style={{ transition: 'stroke-dasharray 0.6s ease' }} />
                    </svg>
                    <Box sx={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <Typography sx={{ fontWeight: 700, fontSize: 16, color: scoreColor }}>{healthScore ?? '—'}</Typography>
                    </Box>
                  </Box>
                </MuiTooltip>
              )}

              <Box sx={{ minWidth: 0 }}>
                <Stack direction="row" alignItems="center" gap={1.5} flexWrap="wrap">
                  <Typography variant="h6" fontWeight={600} noWrap>Infrastructure Health</Typography>
                  {/* Alert status badge (real + predictive) */}
                  {(() => {
                    const realCriticals = activeAlerts.filter((a: any) => a.severity === 'critical' || a.severity === 'high').length
                    const realWarnings = activeAlerts.filter((a: any) => a.severity === 'warning' || a.severity === 'medium').length
                    const predCriticals = predictiveAlerts.filter(a => a.severity === 'critical').length
                    const predWarnings = predictiveAlerts.filter(a => a.severity === 'warning').length
                    const criticals = realCriticals + predCriticals
                    const warnings = realWarnings + predWarnings
                    if (criticals > 0 || warnings > 0) {
                      return (
                        <MuiTooltip title={t('inventory.alertsDialog.title')} arrow>
                          <Stack
                            direction="row"
                            alignItems="center"
                            spacing={0.5}
                            onClick={() => setAlertsDialogOpen(true)}
                            sx={{
                              bgcolor: alpha(criticals > 0 ? theme.palette.error.main : theme.palette.warning.main, 0.1),
                              px: 1,
                              py: 0.25,
                              borderRadius: 1,
                              cursor: 'pointer',
                              transition: 'background-color 0.15s',
                              '&:hover': { bgcolor: alpha(criticals > 0 ? theme.palette.error.main : theme.palette.warning.main, 0.18) },
                            }}
                          >
                            <i className="ri-alarm-warning-line" style={{ fontSize: 13, color: criticals > 0 ? theme.palette.error.main : theme.palette.warning.main }} />
                            <Typography variant="caption" fontWeight={600} sx={{ color: criticals > 0 ? 'error.main' : 'warning.main', fontSize: 11 }}>
                              {criticals > 0 && `${criticals} critical`}
                              {criticals > 0 && warnings > 0 && ', '}
                              {warnings > 0 && `${warnings} warning${warnings > 1 ? 's' : ''}`}
                            </Typography>
                          </Stack>
                        </MuiTooltip>
                      )
                    }
                    return (
                      <Stack direction="row" alignItems="center" spacing={0.5} sx={{ bgcolor: alpha(theme.palette.success.main, 0.1), px: 1, py: 0.25, borderRadius: 1 }}>
                        <i className="ri-shield-check-line" style={{ fontSize: 13, color: theme.palette.success.main }} />
                        <Typography variant="caption" fontWeight={600} sx={{ color: 'success.main', fontSize: 11 }}>
                          {t('resources.noAlerts')}
                        </Typography>
                      </Stack>
                    )
                  })()}
                </Stack>
                <Typography variant="body2" sx={{ color: scoreColor, fontWeight: 600, mb: 0.5 }}>{scoreLabel}</Typography>
                <Stack direction="row" flexWrap="wrap" gap={1.5} sx={{ mt: 0.5 }}>
                  <Typography variant="caption" sx={{ opacity: 0.7 }}>
                    <i className="ri-cloud-line" style={{ fontSize: 13, marginRight: 3, verticalAlign: 'middle' }} />
                    {clusters.length} {clusters.length > 1 ? 'clusters' : 'cluster'}
                  </Typography>
                  <Typography variant="caption" sx={{ opacity: 0.7 }}>
                    <i className="ri-server-line" style={{ fontSize: 13, marginRight: 3, verticalAlign: 'middle' }} />
                    {hosts.length} nodes
                  </Typography>
                  <Typography variant="caption" sx={{ opacity: 0.7 }}>
                    <i className="ri-play-fill" style={{ fontSize: 13, marginRight: 3, verticalAlign: 'middle', color: theme.palette.success.main }} />
                    {vmStats.running} {t('inventory.running')}
                  </Typography>
                  <Typography variant="caption" sx={{ opacity: 0.7 }}>
                    <i className="ri-stop-fill" style={{ fontSize: 13, marginRight: 3, verticalAlign: 'middle' }} />
                    {vmStats.stopped} {t('inventory.stopped')}
                  </Typography>
                  <Typography variant="caption" sx={{ opacity: 0.7 }}>
                    <i className="ri-instance-line" style={{ fontSize: 13, marginRight: 3, verticalAlign: 'middle' }} />
                    {vmStats.total} VMs
                  </Typography>
                  {pbsServers && pbsServers.length > 0 && (
                    <Typography variant="caption" sx={{ opacity: 0.7 }}>
                      <i className="ri-hard-drive-2-line" style={{ fontSize: 13, marginRight: 3, verticalAlign: 'middle' }} />
                      {pbsServers.length} PBS
                    </Typography>
                  )}
                </Stack>
              </Box>
            </Stack>

            {/* Right: Resource Bars (compact) */}
            <Stack spacing={1} justifyContent="center" sx={{ width: 160 }}>
              {resourceLoading && !kpis ? (
                <>
                  <Skeleton variant="rounded" height={14} />
                  <Skeleton variant="rounded" height={14} />
                  <Skeleton variant="rounded" height={14} />
                </>
              ) : kpis ? (
                <>
                  {(() => {
                    const fmtSize = (bytes: number) => {
                      const gb = bytes / 1073741824
                      return gb >= 1024 ? `${(gb / 1024).toFixed(1)} TB` : `${Math.round(gb)} GB`
                    }
                    const storUsed = kpis.storage.used
                    const storTotal = kpis.storage.total
                    return [
                      { label: 'CPU', pct: cpuPct, tooltip: `${kpis.cpu.total} vCPUs — ${Math.round(kpis.cpu.allocated)} allocated, ${Math.round(cpuPct)}% used` },
                      { label: 'RAM', pct: ramPct, tooltip: `${fmtSize(kpis.ram.total)} — ${fmtSize(kpis.ram.allocated)} allocated, ${Math.round(ramPct)}% used` },
                      { label: 'Stor.', pct: storePct, tooltip: `${fmtSize(storUsed)} / ${fmtSize(storTotal)}` },
                    ]
                  })().map(({ label, pct, tooltip }) => (
                    <MuiTooltip key={label} title={tooltip} placement="left" arrow>
                      <Stack direction="row" alignItems="center" spacing={0.75} sx={{ cursor: 'default' }}>
                        <Typography variant="caption" fontWeight={600} sx={{ minWidth: 28, fontSize: 10 }}>{label}</Typography>
                        <LinearProgress
                          variant="determinate"
                          value={Math.min(100, pct)}
                          sx={{
                            flex: 1,
                            height: 6,
                            borderRadius: 0,
                            bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)',
                            '& .MuiLinearProgress-bar': {
                              bgcolor: 'primary.main',
                              borderRadius: 0,
                            },
                          }}
                        />
                        <Typography variant="caption" fontWeight={700} sx={{ minWidth: 28, textAlign: 'right', fontSize: 10 }}>
                          {pct.toFixed(0)}%
                        </Typography>
                      </Stack>
                    </MuiTooltip>
                  ))}
                  {/* DRS score inline */}
                  {isEnterprise && drsHealthScore !== null && (() => {
                    const drsColor = drsHealthScore >= 80 ? theme.palette.success.main : drsHealthScore >= 50 ? theme.palette.warning.main : theme.palette.error.main
                    return (
                      <MuiTooltip title={`DRS: ${drsHealthScore}/100 — Mode: ${(drsStatus?.mode || 'manual')}`} placement="left" arrow>
                        <Stack direction="row" alignItems="center" spacing={0.75} sx={{ cursor: 'default' }}>
                          <Typography variant="caption" fontWeight={600} sx={{ minWidth: 28, fontSize: 10 }}>DRS</Typography>
                          <LinearProgress
                            variant="determinate"
                            value={Math.min(100, drsHealthScore)}
                            sx={{
                              flex: 1,
                              height: 6,
                              borderRadius: 0,
                              bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)',
                              '& .MuiLinearProgress-bar': {
                                bgcolor: drsColor,
                                borderRadius: 0,
                              },
                            }}
                          />
                          <Typography variant="caption" fontWeight={700} sx={{ minWidth: 28, textAlign: 'right', fontSize: 10 }}>
                            {drsHealthScore}
                          </Typography>
                        </Stack>
                      </MuiTooltip>
                    )
                  })()}
                </>
              ) : null}
            </Stack>
          </Box>

        </CardContent>
      </Card>

      {/* Aggregated Infrastructure Graphs */}
      {(infraRrdSeries.length > 0 || infraRrdWindow) && (
        <Box sx={{ mb: 2 }}>
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1.5 }}>
            <Typography fontWeight={600} fontSize={13}>{t('inventory.performances')}</Typography>
            <MetricsRangeSelector timeframe={infraRrdTf} window={infraRrdWindow} onChange={onInfraRrdRangeChange} />
          </Box>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            {/* CPU per node */}
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 0.75, pr: 0.5 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 0.25 }}>
                <Typography variant="caption" fontWeight={600} sx={{ pl: 0.5 }}>CPU</Typography>
                <IconButton size="small" onClick={() => setExpandedGraph('cpu')} sx={{ opacity: 0.4, p: 0.25, '&:hover': { opacity: 1 } }}>
                  <i className="ri-expand-diagonal-line" style={{ fontSize: 14 }} />
                </IconButton>
              </Box>
              <ChartContainer height={170}>
                <AreaChart data={infraRrdSeries} margin={{ top: 2, right: 4, bottom: 0, left: 0 }}>
                  <defs>
                    {infraRrdNodeNames.map(name => (
                      <linearGradient key={`gcpu_${name}`} id={`infraGradCpu_${name}`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor={infraNodeColors[name]} stopOpacity={0.15} />
                        <stop offset="100%" stopColor={infraNodeColors[name]} stopOpacity={0} />
                      </linearGradient>
                    ))}
                  </defs>
                    <XAxis dataKey="t" tickFormatter={v => formatRrdTick(Number(v), infraRrdTf)} minTickGap={40} tick={{ fontSize: 9 }} />
                    <YAxis domain={[0, 100]} tickFormatter={v => `${v}%`} tick={{ fontSize: 9 }} width={36} />
                    <RechartsTooltip
                      wrapperStyle={{ zIndex: 10 }}
                      content={({ active, payload, label }) => {
                        if (!active || !payload?.length) return null
                        const sorted = [...payload].sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0))
                        return (
                          <Box sx={{ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden', boxShadow: '0 4px 14px rgba(0,0,0,0.15)', fontSize: 11, minWidth: 220 }}>
                            <Box sx={{ px: 1.5, py: 0.75, bgcolor: 'rgba(33,150,243,0.1)', borderBottom: '1px solid', borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 0.75 }}>
                              <i className="ri-cpu-line" style={{ fontSize: 13, color: '#2196f3' }} />
                              <Typography variant="caption" sx={{ fontWeight: 700, color: '#2196f3' }}>CPU</Typography>
                              <Typography variant="caption" sx={{ ml: 'auto', opacity: 0.6 }}>{formatRrdTooltipTs(Number(label), infraRrdTf)}</Typography>
                            </Box>
                            <Box sx={{ px: 1.5, py: 0.75 }}>
                            {sorted.map(entry => {
                              const v = Number(entry.value)
                              const valColor = v >= 80 ? '#f44336' : v >= 60 ? '#ff9800' : '#4caf50'
                              return (
                              <Box key={String(entry.dataKey)} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 0.25 }}>
                                <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: entry.color, flexShrink: 0 }} />
                                <Typography variant="caption" sx={{ flex: 1 }}>{String(entry.name).replaceAll('cpu_', '')}</Typography>
                                <Typography variant="caption" sx={{ fontWeight: 600, fontFamily: '"JetBrains Mono", monospace', color: valColor }}>{v.toFixed(1)}%</Typography>
                              </Box>
                              )
                            })}
                            </Box>
                          </Box>
                        )
                      }}
                    />
                  {infraRrdNodeNames.map(name => (
                    <Area key={name} type="monotone" dataKey={`cpu_${name}`} hide={infraRrdHiddenNodes.has(name)} name={`cpu_${name}`} stroke={infraNodeColors[name]} fill={`url(#infraGradCpu_${name})`} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls />
                  ))}
                </AreaChart>
              </ChartContainer>
            </Box>
            {/* Server Load per node */}
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 0.75, pr: 0.5 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 0.25 }}>
                <Typography variant="caption" fontWeight={600} sx={{ pl: 0.5 }}>Server Load</Typography>
                <IconButton size="small" onClick={() => setExpandedGraph('load')} sx={{ opacity: 0.4, p: 0.25, '&:hover': { opacity: 1 } }}>
                  <i className="ri-expand-diagonal-line" style={{ fontSize: 14 }} />
                </IconButton>
              </Box>
              <ChartContainer height={170}>
                <AreaChart data={infraRrdSeries} margin={{ top: 2, right: 4, bottom: 0, left: 0 }}>
                  <defs>
                    {infraRrdNodeNames.map(name => (
                      <linearGradient key={`gload_${name}`} id={`infraGradLoad_${name}`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor={infraNodeColors[name]} stopOpacity={0.25} />
                        <stop offset="100%" stopColor={infraNodeColors[name]} stopOpacity={0} />
                      </linearGradient>
                    ))}
                  </defs>
                    <XAxis dataKey="t" tickFormatter={v => formatRrdTick(Number(v), infraRrdTf)} minTickGap={40} tick={{ fontSize: 8 }} />
                    <YAxis tick={{ fontSize: 8 }} width={30} domain={[0, 'auto']} />
                    <RechartsTooltip
                      wrapperStyle={{ zIndex: 10 }}
                      content={({ active, payload, label }) => {
                        if (!active || !payload?.length) return null
                        const sorted = [...payload].sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0))
                        return (
                          <Box sx={{ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden', boxShadow: '0 4px 14px rgba(0,0,0,0.15)', fontSize: 11, minWidth: 220 }}>
                            <Box sx={{ px: 1.5, py: 0.75, bgcolor: 'rgba(156,39,176,0.1)', borderBottom: '1px solid', borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 0.75 }}>
                              <i className="ri-dashboard-3-line" style={{ fontSize: 13, color: '#9c27b0' }} />
                              <Typography variant="caption" sx={{ fontWeight: 700, color: '#9c27b0' }}>Server Load</Typography>
                              <Typography variant="caption" sx={{ ml: 'auto', opacity: 0.6 }}>{formatRrdTooltipTs(Number(label), infraRrdTf)}</Typography>
                            </Box>
                            <Box sx={{ px: 1.5, py: 0.75 }}>
                            {sorted.map(entry => (
                              <Box key={String(entry.dataKey)} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 0.25 }}>
                                <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: entry.color, flexShrink: 0 }} />
                                <Typography variant="caption" sx={{ flex: 1 }}>{String(entry.name).replaceAll('load_', '')}</Typography>
                                <Typography variant="caption" sx={{ fontWeight: 600, fontFamily: '"JetBrains Mono", monospace' }}>{Number(entry.value).toFixed(2)}</Typography>
                              </Box>
                            ))}
                            </Box>
                          </Box>
                        )
                      }}
                    />
                  {infraRrdNodeNames.map(name => (
                    <Area key={`load_${name}`} type="monotone" dataKey={`load_${name}`} hide={infraRrdHiddenNodes.has(name)} name={`load_${name}`} stroke={infraNodeColors[name]} fill={`url(#infraGradLoad_${name})`} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls />
                  ))}
                </AreaChart>
              </ChartContainer>
            </Box>

            {/* RAM per node */}
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 0.75, pr: 0.5 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 0.25 }}>
                <Typography variant="caption" fontWeight={600} sx={{ pl: 0.5 }}>RAM</Typography>
                <IconButton size="small" onClick={() => setExpandedGraph('ram')} sx={{ opacity: 0.4, p: 0.25, '&:hover': { opacity: 1 } }}>
                  <i className="ri-expand-diagonal-line" style={{ fontSize: 14 }} />
                </IconButton>
              </Box>
              <ChartContainer height={170}>
                <AreaChart data={infraRrdSeries} margin={{ top: 2, right: 4, bottom: 0, left: 0 }}>
                  <defs>
                    {infraRrdNodeNames.map(name => (
                      <linearGradient key={`gram_${name}`} id={`infraGradRam_${name}`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor={infraNodeColors[name]} stopOpacity={0.15} />
                        <stop offset="100%" stopColor={infraNodeColors[name]} stopOpacity={0} />
                      </linearGradient>
                    ))}
                  </defs>
                    <XAxis dataKey="t" tickFormatter={v => formatRrdTick(Number(v), infraRrdTf)} minTickGap={40} tick={{ fontSize: 9 }} />
                    <YAxis domain={[0, 100]} tickFormatter={v => `${v}%`} tick={{ fontSize: 9 }} width={36} />
                    <RechartsTooltip
                      wrapperStyle={{ zIndex: 10 }}
                      content={({ active, payload, label }) => {
                        if (!active || !payload?.length) return null
                        const sorted = [...payload].sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0))
                        return (
                          <Box sx={{ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden', boxShadow: '0 4px 14px rgba(0,0,0,0.15)', fontSize: 11, minWidth: 220 }}>
                            <Box sx={{ px: 1.5, py: 0.75, bgcolor: 'rgba(76,175,80,0.1)', borderBottom: '1px solid', borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 0.75 }}>
                              <i className="ri-ram-line" style={{ fontSize: 13, color: '#4caf50' }} />
                              <Typography variant="caption" sx={{ fontWeight: 700, color: '#4caf50' }}>RAM</Typography>
                              <Typography variant="caption" sx={{ ml: 'auto', opacity: 0.6 }}>{formatRrdTooltipTs(Number(label), infraRrdTf)}</Typography>
                            </Box>
                            <Box sx={{ px: 1.5, py: 0.75 }}>
                            {sorted.map(entry => {
                              const v = Number(entry.value)
                              const valColor = v >= 80 ? '#f44336' : v >= 60 ? '#ff9800' : '#4caf50'
                              return (
                              <Box key={String(entry.dataKey)} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 0.25 }}>
                                <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: entry.color, flexShrink: 0 }} />
                                <Typography variant="caption" sx={{ flex: 1 }}>{String(entry.name).replaceAll('ram_', '')}</Typography>
                                <Typography variant="caption" sx={{ fontWeight: 600, fontFamily: '"JetBrains Mono", monospace', color: valColor }}>{v.toFixed(1)}%</Typography>
                              </Box>
                              )
                            })}
                            </Box>
                          </Box>
                        )
                      }}
                    />
                  {infraRrdNodeNames.map(name => (
                    <Area key={name} type="monotone" dataKey={`ram_${name}`} hide={infraRrdHiddenNodes.has(name)} name={`ram_${name}`} stroke={infraNodeColors[name]} fill={`url(#infraGradRam_${name})`} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls />
                  ))}
                </AreaChart>
              </ChartContainer>
            </Box>
            {/* Network per node (In + Out stacked) */}
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 0.75, pr: 0.5 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 0.25 }}>
                <Typography variant="caption" fontWeight={600} sx={{ pl: 0.5 }}>Network</Typography>
                <IconButton size="small" onClick={() => setExpandedGraph('net')} sx={{ opacity: 0.4, p: 0.25, '&:hover': { opacity: 1 } }}>
                  <i className="ri-expand-diagonal-line" style={{ fontSize: 14 }} />
                </IconButton>
              </Box>
              <ChartContainer height={170}>
                <AreaChart data={infraRrdSeries} margin={{ top: 2, right: 4, bottom: 0, left: 0 }}>
                  <defs>
                    {infraRrdNodeNames.map(name => (
                      <React.Fragment key={`gnet_${name}`}>
                        <linearGradient id={`infraGradNetIn_${name}`} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor={infraNodeColors[name]} stopOpacity={0.15} />
                          <stop offset="100%" stopColor={infraNodeColors[name]} stopOpacity={0} />
                        </linearGradient>
                      </React.Fragment>
                    ))}
                  </defs>
                    <XAxis dataKey="t" tickFormatter={v => formatRrdTick(Number(v), infraRrdTf)} minTickGap={40} tick={{ fontSize: 9 }} />
                    <YAxis tickFormatter={v => formatBps(Number(v))} tick={{ fontSize: 9 }} width={45} />
                    <RechartsTooltip
                      wrapperStyle={{ zIndex: 10 }}
                      content={({ active, payload, label }) => {
                        if (!active || !payload?.length) return null
                        const sorted = [...payload].sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0))
                        return (
                          <Box sx={{ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden', boxShadow: '0 4px 14px rgba(0,0,0,0.15)', fontSize: 11, minWidth: 220 }}>
                            <Box sx={{ px: 1.5, py: 0.75, bgcolor: 'rgba(255,152,0,0.1)', borderBottom: '1px solid', borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 0.75 }}>
                              <i className="ri-wifi-line" style={{ fontSize: 13, color: '#ff9800' }} />
                              <Typography variant="caption" sx={{ fontWeight: 700, color: '#ff9800' }}>Network</Typography>
                              <Typography variant="caption" sx={{ ml: 'auto', opacity: 0.6 }}>{formatRrdTooltipTs(Number(label), infraRrdTf)}</Typography>
                            </Box>
                            <Box sx={{ px: 1.5, py: 0.75 }}>
                            {sorted.map(entry => {
                              const isOut = String(entry.name).startsWith('netOut_')
                              const nodeName = String(entry.name).replace(/^net(In|Out)_/, '')
                              return (
                                <Box key={String(entry.dataKey)} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 0.25 }}>
                                  <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: entry.color, flexShrink: 0 }} />
                                  <Typography variant="caption" sx={{ flex: 1 }}>{nodeName} {isOut ? '↑ Out' : '↓ In'}</Typography>
                                  <Typography variant="caption" sx={{ fontWeight: 600, fontFamily: '"JetBrains Mono", monospace' }}>{formatBps(Number(entry.value))}</Typography>
                                </Box>
                              )
                            })}
                            </Box>
                          </Box>
                        )
                      }}
                    />
                  {infraRrdNodeNames.map(name => (
                    <Area key={`in_${name}`} type="monotone" dataKey={`netIn_${name}`} hide={infraRrdHiddenNodes.has(name)} name={`netIn_${name}`} stroke={infraNodeColors[name]} fill={`url(#infraGradNetIn_${name})`} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls />
                  ))}
                  {infraRrdNodeNames.map(name => (
                    <Area key={`out_${name}`} type="monotone" dataKey={`netOut_${name}`} hide={infraRrdHiddenNodes.has(name)} name={`netOut_${name}`} stroke={infraNodeColors[name]} fill="none" strokeWidth={1} strokeDasharray="3 3" dot={false} isAnimationActive={false} connectNulls />
                  ))}
                </AreaChart>
              </ChartContainer>
            </Box>

          </Box>
        </Box>
      )}
      {/* Graph overlay */}
      {expandedGraph && (
        <Box
          onClick={() => setExpandedGraph(null)}
          sx={{
            position: 'fixed', inset: 0, zIndex: 1300,
            bgcolor: 'rgba(0,0,0,0.6)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            p: 4,
          }}
        >
          <Box
            onClick={(e) => e.stopPropagation()}
            sx={{
              bgcolor: 'background.paper',
              borderRadius: 2,
              border: '1px solid',
              borderColor: 'divider',
              boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
              width: '90%',
              maxWidth: 1200,
              p: 3,
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 2 }}>
              <Typography fontWeight={600}>
                {expandedGraph === 'cpu' ? 'CPU' : expandedGraph === 'load' ? 'Server Load' : expandedGraph === 'ram' ? 'RAM' : 'Network'}
              </Typography>
              <IconButton size="small" onClick={() => setExpandedGraph(null)}>
                <i className="ri-close-line" style={{ fontSize: 18 }} />
              </IconButton>
            </Box>
            <ChartContainer height={500}>
              {expandedGraph === 'cpu' ? (
                  <AreaChart data={infraRrdSeries} margin={{ top: 2, right: 4, bottom: 0, left: 0 }}>
                    <defs>
                      {infraRrdNodeNames.map(name => (
                        <linearGradient key={`gcpu_ex_${name}`} id={`exGradCpu_${name}`} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor={infraNodeColors[name]} stopOpacity={0.15} />
                          <stop offset="100%" stopColor={infraNodeColors[name]} stopOpacity={0} />
                        </linearGradient>
                      ))}
                    </defs>
                    <XAxis dataKey="t" tickFormatter={v => formatRrdTick(Number(v), infraRrdTf)} minTickGap={40} tick={{ fontSize: 10 }} />
                    <YAxis domain={[0, 100]} tickFormatter={v => `${v}%`} tick={{ fontSize: 10 }} width={40} />
                    <CartesianGrid strokeDasharray="3 3" opacity={0.1} />
                    <RechartsTooltip wrapperStyle={{ zIndex: 1400 }} content={({ active, payload, label }) => {
                      if (!active || !payload?.length) return null
                      const sorted = [...payload].filter(e => !infraRrdHiddenNodes.has(String(e.name).replaceAll('cpu_', ''))).sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0))
                      return (
                        <Box sx={{ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden', boxShadow: '0 4px 14px rgba(0,0,0,0.15)', fontSize: 11, minWidth: 220 }}>
                          <Box sx={{ px: 1.5, py: 0.75, bgcolor: 'rgba(33,150,243,0.1)', borderBottom: '1px solid', borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 0.75 }}>
                            <i className="ri-cpu-line" style={{ fontSize: 13, color: '#2196f3' }} />
                            <Typography variant="caption" sx={{ fontWeight: 700, color: '#2196f3' }}>CPU</Typography>
                            <Typography variant="caption" sx={{ ml: 'auto', opacity: 0.6 }}>{formatRrdTooltipTs(Number(label), infraRrdTf)}</Typography>
                          </Box>
                          <Box sx={{ px: 1.5, py: 0.75 }}>
                            {sorted.map(entry => { const v = Number(entry.value); const valColor = v >= 80 ? '#f44336' : v >= 60 ? '#ff9800' : '#4caf50'; return (
                              <Box key={String(entry.dataKey)} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 0.25 }}>
                                <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: entry.color, flexShrink: 0 }} />
                                <Typography variant="caption" sx={{ flex: 1 }}>{String(entry.name).replaceAll('cpu_', '')}</Typography>
                                <Typography variant="caption" sx={{ fontWeight: 600, fontFamily: '"JetBrains Mono", monospace', color: valColor }}>{v.toFixed(1)}%</Typography>
                              </Box>
                            )})}
                          </Box>
                        </Box>
                      )
                    }} />
                    {infraRrdNodeNames.map(name => (
                      <Area key={name} type="monotone" dataKey={`cpu_${name}`} name={`cpu_${name}`} stroke={infraNodeColors[name]} fill={`url(#exGradCpu_${name})`} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls hide={infraRrdHiddenNodes.has(name)} />
                    ))}
                  </AreaChart>
                ) : expandedGraph === 'load' ? (
                  <AreaChart data={infraRrdSeries} margin={{ top: 2, right: 4, bottom: 0, left: 0 }}>
                    <defs>
                      {infraRrdNodeNames.map(name => (
                        <linearGradient key={`gload_ex_${name}`} id={`exGradLoad_${name}`} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor={infraNodeColors[name]} stopOpacity={0.15} />
                          <stop offset="100%" stopColor={infraNodeColors[name]} stopOpacity={0} />
                        </linearGradient>
                      ))}
                    </defs>
                    <XAxis dataKey="t" tickFormatter={v => formatRrdTick(Number(v), infraRrdTf)} minTickGap={40} tick={{ fontSize: 10 }} />
                    <YAxis tick={{ fontSize: 10 }} width={35} domain={[0, 'auto']} />
                    <CartesianGrid strokeDasharray="3 3" opacity={0.1} />
                    <RechartsTooltip wrapperStyle={{ zIndex: 1400 }} content={({ active, payload, label }) => {
                      if (!active || !payload?.length) return null
                      const sorted = [...payload].filter(e => !infraRrdHiddenNodes.has(String(e.name).replaceAll('load_', ''))).sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0))
                      return (
                        <Box sx={{ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden', boxShadow: '0 4px 14px rgba(0,0,0,0.15)', fontSize: 11, minWidth: 220 }}>
                          <Box sx={{ px: 1.5, py: 0.75, bgcolor: 'rgba(156,39,176,0.1)', borderBottom: '1px solid', borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 0.75 }}>
                            <i className="ri-dashboard-3-line" style={{ fontSize: 13, color: '#9c27b0' }} />
                            <Typography variant="caption" sx={{ fontWeight: 700, color: '#9c27b0' }}>Server Load</Typography>
                            <Typography variant="caption" sx={{ ml: 'auto', opacity: 0.6 }}>{formatRrdTooltipTs(Number(label), infraRrdTf)}</Typography>
                          </Box>
                          <Box sx={{ px: 1.5, py: 0.75 }}>
                            {sorted.map(entry => (
                              <Box key={String(entry.dataKey)} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 0.25 }}>
                                <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: entry.color, flexShrink: 0 }} />
                                <Typography variant="caption" sx={{ flex: 1 }}>{String(entry.name).replaceAll('load_', '')}</Typography>
                                <Typography variant="caption" sx={{ fontWeight: 600, fontFamily: '"JetBrains Mono", monospace' }}>{Number(entry.value).toFixed(2)}</Typography>
                              </Box>
                            ))}
                          </Box>
                        </Box>
                      )
                    }} />
                    {infraRrdNodeNames.map(name => (
                      <Area key={`load_${name}`} type="monotone" dataKey={`load_${name}`} name={`load_${name}`} stroke={infraNodeColors[name]} fill={`url(#exGradLoad_${name})`} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls hide={infraRrdHiddenNodes.has(name)} />
                    ))}
                  </AreaChart>
                ) : expandedGraph === 'ram' ? (
                  <AreaChart data={infraRrdSeries} margin={{ top: 2, right: 4, bottom: 0, left: 0 }}>
                    <defs>
                      {infraRrdNodeNames.map(name => (
                        <linearGradient key={`gram_ex_${name}`} id={`exGradRam_${name}`} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor={infraNodeColors[name]} stopOpacity={0.15} />
                          <stop offset="100%" stopColor={infraNodeColors[name]} stopOpacity={0} />
                        </linearGradient>
                      ))}
                    </defs>
                    <XAxis dataKey="t" tickFormatter={v => formatRrdTick(Number(v), infraRrdTf)} minTickGap={40} tick={{ fontSize: 10 }} />
                    <YAxis domain={[0, 100]} tickFormatter={v => `${v}%`} tick={{ fontSize: 10 }} width={40} />
                    <CartesianGrid strokeDasharray="3 3" opacity={0.1} />
                    <RechartsTooltip wrapperStyle={{ zIndex: 1400 }} content={({ active, payload, label }) => {
                      if (!active || !payload?.length) return null
                      const sorted = [...payload].filter(e => !infraRrdHiddenNodes.has(String(e.name).replaceAll('ram_', ''))).sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0))
                      return (
                        <Box sx={{ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden', boxShadow: '0 4px 14px rgba(0,0,0,0.15)', fontSize: 11, minWidth: 220 }}>
                          <Box sx={{ px: 1.5, py: 0.75, bgcolor: 'rgba(76,175,80,0.1)', borderBottom: '1px solid', borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 0.75 }}>
                            <i className="ri-ram-line" style={{ fontSize: 13, color: '#4caf50' }} />
                            <Typography variant="caption" sx={{ fontWeight: 700, color: '#4caf50' }}>RAM</Typography>
                            <Typography variant="caption" sx={{ ml: 'auto', opacity: 0.6 }}>{formatRrdTooltipTs(Number(label), infraRrdTf)}</Typography>
                          </Box>
                          <Box sx={{ px: 1.5, py: 0.75 }}>
                            {sorted.map(entry => { const v = Number(entry.value); const valColor = v >= 80 ? '#f44336' : v >= 60 ? '#ff9800' : '#4caf50'; return (
                              <Box key={String(entry.dataKey)} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 0.25 }}>
                                <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: entry.color, flexShrink: 0 }} />
                                <Typography variant="caption" sx={{ flex: 1 }}>{String(entry.name).replaceAll('ram_', '')}</Typography>
                                <Typography variant="caption" sx={{ fontWeight: 600, fontFamily: '"JetBrains Mono", monospace', color: valColor }}>{v.toFixed(1)}%</Typography>
                              </Box>
                            )})}
                          </Box>
                        </Box>
                      )
                    }} />
                    {infraRrdNodeNames.map(name => (
                      <Area key={name} type="monotone" dataKey={`ram_${name}`} name={`ram_${name}`} stroke={infraNodeColors[name]} fill={`url(#exGradRam_${name})`} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls hide={infraRrdHiddenNodes.has(name)} />
                    ))}
                  </AreaChart>
                ) : (
                  <AreaChart data={infraRrdSeries} margin={{ top: 2, right: 4, bottom: 0, left: 0 }}>
                    <defs>
                      {infraRrdNodeNames.map(name => (
                        <React.Fragment key={`gnet_ex_${name}`}>
                          <linearGradient id={`exGradNetIn_${name}`} x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor={infraNodeColors[name]} stopOpacity={0.15} />
                            <stop offset="100%" stopColor={infraNodeColors[name]} stopOpacity={0} />
                          </linearGradient>
                        </React.Fragment>
                      ))}
                    </defs>
                    <XAxis dataKey="t" tickFormatter={v => formatRrdTick(Number(v), infraRrdTf)} minTickGap={40} tick={{ fontSize: 10 }} />
                    <YAxis tickFormatter={v => formatBps(Number(v))} tick={{ fontSize: 10 }} width={50} />
                    <CartesianGrid strokeDasharray="3 3" opacity={0.1} />
                    <RechartsTooltip wrapperStyle={{ zIndex: 1400 }} content={({ active, payload, label }) => {
                      if (!active || !payload?.length) return null
                      const sorted = [...payload].sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0))
                      return (
                        <Box sx={{ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden', boxShadow: '0 4px 14px rgba(0,0,0,0.15)', fontSize: 11, minWidth: 220 }}>
                          <Box sx={{ px: 1.5, py: 0.75, bgcolor: 'rgba(255,152,0,0.1)', borderBottom: '1px solid', borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 0.75 }}>
                            <i className="ri-wifi-line" style={{ fontSize: 13, color: '#ff9800' }} />
                            <Typography variant="caption" sx={{ fontWeight: 700, color: '#ff9800' }}>Network</Typography>
                            <Typography variant="caption" sx={{ ml: 'auto', opacity: 0.6 }}>{formatRrdTooltipTs(Number(label), infraRrdTf)}</Typography>
                          </Box>
                          <Box sx={{ px: 1.5, py: 0.75 }}>
                            {sorted.map(entry => {
                              const isOut = String(entry.name).startsWith('netOut_')
                              const nodeName = String(entry.name).replace(/^net(In|Out)_/, '')
                              return (
                                <Box key={String(entry.dataKey)} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 0.25 }}>
                                  <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: entry.color, flexShrink: 0 }} />
                                  <Typography variant="caption" sx={{ flex: 1 }}>{nodeName} {isOut ? '↑ Out' : '↓ In'}</Typography>
                                  <Typography variant="caption" sx={{ fontWeight: 600, fontFamily: '"JetBrains Mono", monospace' }}>{formatBps(Number(entry.value))}</Typography>
                                </Box>
                              )
                            })}
                          </Box>
                        </Box>
                      )
                    }} />
                    {infraRrdNodeNames.map(name => (
                      <Area key={`in_${name}`} type="monotone" dataKey={`netIn_${name}`} name={`netIn_${name}`} stroke={infraNodeColors[name]} fill={`url(#exGradNetIn_${name})`} strokeWidth={1.5} dot={false} isAnimationActive={false} connectNulls hide={infraRrdHiddenNodes.has(name)} />
                    ))}
                    {infraRrdNodeNames.map(name => (
                      <Area key={`out_${name}`} type="monotone" dataKey={`netOut_${name}`} name={`netOut_${name}`} stroke={infraNodeColors[name]} fill="none" strokeWidth={1} strokeDasharray="3 3" dot={false} isAnimationActive={false} connectNulls hide={infraRrdHiddenNodes.has(name)} />
                    ))}
                  </AreaChart>
                )}
            </ChartContainer>
          </Box>
        </Box>
      )}

      {infraRrdLoading && infraRrdSeries.length === 0 && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 2, opacity: 0.6 }}>
          <CircularProgress size={16} />
          <Typography variant="caption">{t('inventory.performances')}...</Typography>
        </Box>
      )}

      <AlertsDrillDownDialog
        open={alertsDialogOpen}
        onClose={() => setAlertsDialogOpen(false)}
        activeAlerts={activeAlerts}
        predictiveAlerts={predictiveAlerts}
      />

    </Box>
  )
}


export default RootInventoryView
