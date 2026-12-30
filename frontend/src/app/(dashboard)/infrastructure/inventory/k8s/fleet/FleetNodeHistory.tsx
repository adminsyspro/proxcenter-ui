import { useEffect, useMemo, useState } from 'react'
import { Box, Skeleton, ToggleButton, ToggleButtonGroup, Typography, useTheme } from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { AreaChart, Area, CartesianGrid, Tooltip as RTooltip, XAxis, YAxis } from 'recharts'
import ChartContainer from '@/components/ChartContainer'
import { widgetColors } from '@/components/dashboard/widgets/themeColors'
import type { NodeVm } from '@/lib/k8s/server/nodeVms'
import { batchesOf, mergeSeries, nodeColor, rrdPathOf, type HistoryMetric } from '@/lib/k8s/overview/nodeHistory'
import type { RrdTimeframe } from '@/lib/metrics/rrdRange'
import { formatValue, NodeTooltipGrid, NodeTooltipRow, NotGraphedHint, TooltipHead } from '../[id]/overview/NodeHistory'

const METRICS: HistoryMetric[] = ['cpu', 'ram', 'net', 'disk']
const PERIODS: RrdTimeframe[] = ['hour', 'day', 'week', 'month', 'year']
const SMALL_TOGGLE = { '& .MuiToggleButton-root': { px: 1, py: 0.25, fontSize: '0.75rem', textTransform: 'none' } }

type Links = { state: 'loading' } | { state: 'error' } | { state: 'ready'; nodes: NodeVm[] }
/** One node of one cluster on the graph; `key` is unique across clusters, whose node names may repeat. */
type Line = { key: string; clusterId: string; clusterName: string; vm: NodeVm; color: string }

const isPercent = (m: HistoryMetric) => m === 'cpu' || m === 'ram'

/**
 * The graph's tooltip: metric and time, then each cluster, by name, with its
 * nodes under it, the busiest first, each with its colour, its VM and its value.
 */
export function FleetHistoryTooltip({ active, payload, label, metric, lines }: {
  active?: boolean
  payload?: ReadonlyArray<{ dataKey?: unknown; name?: unknown; value?: unknown; color?: string }>
  label?: unknown
  metric: HistoryMetric
  lines: ReadonlyMap<string, { clusterName: string; vm: NodeVm }>
}) {
  const c = widgetColors(useTheme().palette.mode === 'dark')
  if (!active || !payload?.length) return null
  const groups = new Map<string, { key: string; vm: NodeVm; value: number; color?: string }[]>()
  for (const e of payload) {
    const line = lines.get(String(e.dataKey))
    if (!line) continue
    groups.set(line.clusterName, [...(groups.get(line.clusterName) ?? []), { key: String(e.dataKey), vm: line.vm, value: Number(e.value), color: e.color }])
  }
  const clusters = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  return (
    <Box sx={{ bgcolor: c.tooltipBg, border: `1px solid ${c.tooltipBorder}`, borderRadius: '6px', overflow: 'hidden', fontSize: '0.7143rem', minWidth: 280, color: c.tooltipText }}>
      <TooltipHead metric={metric} label={label} />
      <NodeTooltipGrid>
        {clusters.map(([name, nodes], i) => [
          <Box key={name} sx={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 0.5, fontWeight: 700, pt: i ? 0.5 : 0, mt: i ? 0.25 : 0, borderTop: i ? `1px solid ${c.tooltipBorder}` : undefined }}>
            <img src="/images/kubernetes-logo.svg" alt="" width={12} height={12} />
            {name}
          </Box>,
          ...nodes.sort((a, b) => b.value - a.value).map(n => <NodeTooltipRow key={n.key} vm={n.vm} name={n.vm.node} color={n.color} value={n.value} metric={metric} />),
        ])}
      </NodeTooltipGrid>
    </Box>
  )
}

/**
 * The Node usage graph of the whole fleet: every node of every cluster, one
 * series each, from the Proxmox VMs behind them. The VMs of all the clusters
 * are read together, one history batch per Proxmox connection.
 */
export function FleetNodeHistory({ clusters }: { clusters: { id: string; name: string }[] }) {
  const t = useTranslations('kubernetes.explorer.overview.history')
  const tf = useTranslations('kubernetes.fleet.overview.history')
  const locale = useLocale()
  const theme = useTheme()
  const c = widgetColors(theme.palette.mode === 'dark')
  const [links, setLinks] = useState<Record<string, Links>>({})
  const [period, setPeriod] = useState<RrdTimeframe>('hour')
  const [metric, setMetric] = useState<HistoryMetric>('cpu')
  const [series, setSeries] = useState<{ node: string; rows: any[] }[] | null>(null)
  // The page hands a new array on each of its renders, and reorders its tiles
  // as problems come in: the clusters are kept by content, by name, so that
  // neither asks Proxmox again nor repaints a node.
  const listKey = JSON.stringify(clusters.map(k => [k.id, k.name]).sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0])))
  const list = useMemo(() => (JSON.parse(listKey) as [string, string][]).map(([id, name]) => ({ id, name })), [listKey])
  const idsKey = list.map(k => k.id).join(',')

  useEffect(() => {
    const ac = new AbortController()
    const ids = idsKey ? idsKey.split(',') : []
    setLinks(Object.fromEntries(ids.map(id => [id, { state: 'loading' } as Links])))
    for (const id of ids) {
      fetch(`/api/v1/k8s/clusters/${encodeURIComponent(id)}/node-vms`, { signal: ac.signal })
        .then(async res => {
          const body = res.ok ? await res.json().catch(() => null) : null
          if (!ac.signal.aborted) setLinks(prev => ({ ...prev, [id]: Array.isArray(body?.nodes) ? { state: 'ready', nodes: body.nodes } : { state: 'error' } }))
        })
        .catch(err => { if ((err as Error).name !== 'AbortError') setLinks(prev => ({ ...prev, [id]: { state: 'error' } })) })
    }
    return () => ac.abort()
  }, [idsKey])

  const settled = list.length > 0 && list.every(k => links[k.id] && links[k.id].state !== 'loading')

  // Colours follow the node through the whole list, never its rank among the graphed ones.
  const lines = useMemo<Line[]>(() => {
    if (!settled) return []
    const out: Line[] = []
    for (const k of list) {
      const l = links[k.id]
      if (l?.state !== 'ready') continue
      for (const vm of l.nodes) {
        if (!rrdPathOf(vm)) continue
        out.push({ key: `${k.id}/${vm.node}`, clusterId: k.id, clusterName: k.name, vm, color: nodeColor(out.length) })
      }
    }
    return out
  }, [settled, list, links])

  useEffect(() => {
    if (!lines.length) return
    const ac = new AbortController()
    setSeries(null)
    void Promise.all(batchesOf(lines.map(l => l.vm)).map(async b => {
      const res = await fetch(`/api/v1/connections/${encodeURIComponent(b.connectionId)}/rrd/batch`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: b.paths, timeframe: period }), signal: ac.signal,
      }).catch(() => null)
      const body = res?.ok ? await res.json().catch(() => null) : null
      return { connectionId: b.connectionId, data: (body?.data ?? {}) as Record<string, any[]> }
    })).then(answers => {
      if (ac.signal.aborted) return
      const byPath = new Map<string, any[]>(answers.flatMap(a => Object.entries(a.data).map(([path, rows]): [string, any[]] => [`${a.connectionId}${path}`, rows])))
      setSeries(lines.map(l => ({ node: l.key, rows: byPath.get(`${l.vm.connectionId}${rrdPathOf(l.vm)}`) ?? [] })))
    })
    return () => ac.abort()
  }, [lines, period])

  const data = useMemo(() => (series ? mergeSeries(series, metric) : []), [series, metric])
  const lineOf = useMemo(() => new Map(lines.map(l => [l.key, l])), [lines])
  const graphedClusters = new Set(lines.map(l => l.clusterId)).size
  // What is not on the graph, and why: named beside the title, never in a legend.
  const notGraphed: string[] = []
  if (settled) {
    for (const k of list) {
      const l = links[k.id]
      if (l?.state === 'error') notGraphed.push(`${k.name}, ${tf('error')}`)
      if (l?.state === 'ready') for (const n of l.nodes) if (!rrdPathOf(n)) notGraphed.push(`${k.name} · ${n.node}, ${t(`reason.${n.reason ?? 'no_match'}`)}`)
    }
    for (const s of series ?? []) if (s.rows.length === 0) { const l = lineOf.get(s.node); if (l) notGraphed.push(`${l.clusterName} · ${l.vm.node}, ${t('missing')}`) }
  }
  const fmtValue = (v: number) => formatValue(metric, v)
  const fmtTime = (s: number) => {
    const d = new Date(s * 1000)
    return period === 'hour' || period === 'day'
      ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString(locale, { day: '2-digit', month: '2-digit' })
  }

  return (
    <Box data-testid="fleet-node-usage" sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', bgcolor: 'background.paper', p: 2, display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <Typography sx={{ fontSize: '0.8125rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4, opacity: 0.8 }}>{t('title')}</Typography>
        {lines.length > 0 && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{tf('summary', { nodes: lines.length, clusters: graphedClusters })}</Typography>}
        <NotGraphedHint items={notGraphed} />
        <Box sx={{ flex: 1 }} />
        <ToggleButtonGroup size="small" exclusive value={metric} onChange={(_, v) => v && setMetric(v)} sx={SMALL_TOGGLE}>
          {METRICS.map(m => <ToggleButton key={m} value={m}>{t(`metric.${m}`)}</ToggleButton>)}
        </ToggleButtonGroup>
        <ToggleButtonGroup size="small" exclusive value={period} onChange={(_, v) => v && setPeriod(v)} sx={SMALL_TOGGLE}>
          {PERIODS.map(p => <ToggleButton key={p} value={p}>{t(`period.${p}`)}</ToggleButton>)}
        </ToggleButtonGroup>
      </Box>

      {!settled && <Skeleton variant="rounded" height={260} aria-busy="true" />}
      {settled && lines.length === 0 && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{tf('none')}</Typography>}

      {lines.length > 0 && (
        <Box sx={{ height: 260, width: '100%' }}>
          {series === null
            ? <Skeleton variant="rounded" height="100%" aria-busy="true" />
            : (
              <ChartContainer>
                <AreaChart data={data} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                  <defs>
                    {lines.map((l, i) => (
                      <linearGradient key={l.key} id={`k8s-fleet-hist-${i}`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={l.color} stopOpacity={0.18} />
                        <stop offset="95%" stopColor={l.color} stopOpacity={0.01} />
                      </linearGradient>
                    ))}
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke={c.borderLight} />
                  <XAxis dataKey="time" tickFormatter={fmtTime} tick={{ fontSize: '0.6429rem', fill: c.textMuted }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={40} />
                  <YAxis domain={isPercent(metric) ? [0, 100] : [0, 'auto']} tickFormatter={fmtValue} width={72} tick={{ fontSize: '0.6429rem', fill: c.textMuted }} tickLine={false} axisLine={false} />
                  <RTooltip content={<FleetHistoryTooltip metric={metric} lines={lineOf} />} wrapperStyle={{ backgroundColor: 'transparent', zIndex: 10 }} />
                  {lines.map((l, i) => (
                    <Area key={l.key} type="monotone" dataKey={l.key} name={l.vm.node} stroke={l.color} strokeWidth={1.5} fill={`url(#k8s-fleet-hist-${i})`} dot={false} connectNulls isAnimationActive={false} />
                  ))}
                </AreaChart>
              </ChartContainer>
            )}
        </Box>
      )}

    </Box>
  )
}
