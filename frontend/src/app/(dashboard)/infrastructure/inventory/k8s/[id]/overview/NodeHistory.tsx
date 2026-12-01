'use client'
import { useEffect, useMemo, useState } from 'react'
import { Alert, Box, CircularProgress, ToggleButton, ToggleButtonGroup, Typography, useTheme } from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { AreaChart, Area, CartesianGrid, Tooltip as RTooltip, XAxis, YAxis } from 'recharts'
import ChartContainer from '@/components/ChartContainer'
import { NODE_COLORS, widgetColors } from '@/components/dashboard/widgets/themeColors'
import type { NodeVm } from '@/lib/k8s/server/nodeVms'
import { batchesOf, mergeSeries, rrdPathOf, type HistoryMetric } from '@/lib/k8s/overview/nodeHistory'
import { formatBytes } from '@/lib/k8s/metrics'
import type { RrdTimeframe } from '@/lib/metrics/rrdRange'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { KindIcon } from '../KindIcon'

const METRICS: HistoryMetric[] = ['cpu', 'ram', 'net', 'disk']
const PERIODS: RrdTimeframe[] = ['hour', 'day', 'week', 'month', 'year']
const SMALL_TOGGLE = { '& .MuiToggleButton-root': { px: 1, py: 0.25, fontSize: '0.75rem', textTransform: 'none' } }

type Links = { state: 'loading' } | { state: 'error' } | { state: 'ready'; nodes: NodeVm[] }
type Series = { node: string; rows: any[] }[]

const isPercent = (m: HistoryMetric) => m === 'cpu' || m === 'ram'
const METRIC_ICON: Record<HistoryMetric, string> = { cpu: 'ri-cpu-line', ram: 'ri-ram-2-line', net: 'ri-arrow-up-down-line', disk: 'ri-hard-drive-3-line' }

function formatValue(metric: HistoryMetric, v: number): string {
  return isPercent(metric) ? `${Math.round(v)}%` : `${formatBytes(v)}/s`
}

/** The chart's tooltip, on the dashboard's model: metric and time, then each node with its Kubernetes icon and value. */
export function HistoryTooltip({ active, payload, label, metric }: {
  active?: boolean
  payload?: ReadonlyArray<{ dataKey?: unknown; name?: unknown; value?: unknown; color?: string }>
  label?: unknown
  metric: HistoryMetric
}) {
  const t = useTranslations('kubernetes.explorer.overview.history')
  const locale = useLocale()
  const theme = useTheme()
  const c = widgetColors(theme.palette.mode === 'dark')
  if (!active || !payload?.length) return null
  const node = kindByApiKind('node')
  return (
    <Box sx={{ bgcolor: c.tooltipBg, border: `1px solid ${c.tooltipBorder}`, borderRadius: '6px', overflow: 'hidden', fontSize: '0.7143rem', minWidth: 160, color: c.tooltipText }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, px: 1, py: 0.25, bgcolor: c.surfaceActive, fontWeight: 700 }}>
        <Box component="i" className={METRIC_ICON[metric]} />
        {t(`metric.${metric}`)}
        <Box component="span" sx={{ ml: 'auto', fontWeight: 400, opacity: 0.8 }}>{new Date(Number(label) * 1000).toLocaleString(locale)}</Box>
      </Box>
      <Box sx={{ px: 1, py: 0.5, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
        {payload.map(e => (
          <Box key={String(e.dataKey)} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <Box sx={{ width: 6, height: 6, borderRadius: '50%', bgcolor: e.color, flexShrink: 0 }} />
            <KindIcon icon={node?.icon ?? 'ri-server-line'} iconImg={node?.iconImg} size={13} />
            <Box component="span" sx={{ flex: 1 }}>{String(e.name)}</Box>
            <Box component="span" sx={{ fontWeight: 700, ml: 1 }}>{formatValue(metric, Number(e.value))}</Box>
          </Box>
        ))}
      </Box>
    </Box>
  )
}

/** CPU, RAM, network and disk of the Proxmox VMs behind the cluster's nodes, one series per node. */
export function NodeHistory({ clusterId, refreshTick = 0 }: { clusterId: string; refreshTick?: number }) {
  const t = useTranslations('kubernetes.explorer.overview.history')
  const locale = useLocale()
  const theme = useTheme()
  const c = widgetColors(theme.palette.mode === 'dark')
  const [links, setLinks] = useState<Links>({ state: 'loading' })
  const [period, setPeriod] = useState<RrdTimeframe>('hour')
  const [metric, setMetric] = useState<HistoryMetric>('cpu')
  const [series, setSeries] = useState<Series | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/node-vms`, { signal: ac.signal })
      .then(async res => {
        const body = res.ok ? await res.json().catch(() => null) : null
        setLinks(Array.isArray(body?.nodes) ? { state: 'ready', nodes: body.nodes } : { state: 'error' })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLinks({ state: 'error' }) })
    return () => ac.abort()
  }, [clusterId, refreshTick])

  const linked = useMemo(() => (links.state === 'ready' ? links.nodes.filter(n => rrdPathOf(n)) : []), [links])
  const unlinked = links.state === 'ready' ? links.nodes.filter(n => !rrdPathOf(n)) : []

  useEffect(() => {
    if (!linked.length) return
    const ac = new AbortController()
    setSeries(null)
    void Promise.all(batchesOf(linked).map(async b => {
      const res = await fetch(`/api/v1/connections/${encodeURIComponent(b.connectionId)}/rrd/batch`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: b.paths, timeframe: period }), signal: ac.signal,
      }).catch(() => null)
      const body = res?.ok ? await res.json().catch(() => null) : null
      return { connectionId: b.connectionId, data: (body?.data ?? {}) as Record<string, any[]> }
    })).then(answers => {
      if (ac.signal.aborted) return
      const byKey = new Map<string, any[]>(answers.flatMap(a => Object.entries(a.data).map(([path, rows]): [string, any[]] => [`${a.connectionId}${path}`, rows])))
      setSeries(linked.map(n => ({ node: n.node, rows: byKey.get(`${n.connectionId}${rrdPathOf(n)}`) ?? [] })))
    })
    return () => ac.abort()
  }, [linked, period])

  const data = useMemo(() => (series ? mergeSeries(series, metric) : []), [series, metric])
  const missing = new Set((series ?? []).filter(s => s.rows.length === 0).map(s => s.node))
  const fmtValue = (v: number) => formatValue(metric, v)
  const fmtTime = (s: number) => {
    const d = new Date(s * 1000)
    return period === 'hour' || period === 'day'
      ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString(locale, { day: '2-digit', month: '2-digit' })
  }

  return (
    <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', bgcolor: 'background.paper', p: 2, display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <Typography sx={{ fontSize: '0.8125rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4, opacity: 0.8 }}>{t('title')}</Typography>
        <Box sx={{ flex: 1 }} />
        <ToggleButtonGroup size="small" exclusive value={metric} onChange={(_, v) => v && setMetric(v)} sx={SMALL_TOGGLE}>
          {METRICS.map(m => <ToggleButton key={m} value={m}>{t(`metric.${m}`)}</ToggleButton>)}
        </ToggleButtonGroup>
        <ToggleButtonGroup size="small" exclusive value={period} onChange={(_, v) => v && setPeriod(v)} sx={SMALL_TOGGLE}>
          {PERIODS.map(p => <ToggleButton key={p} value={p}>{t(`period.${p}`)}</ToggleButton>)}
        </ToggleButtonGroup>
      </Box>

      {links.state === 'loading' && <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress size={22} /></Box>}
      {links.state === 'error' && <Alert severity="warning">{t('error')}</Alert>}
      {links.state === 'ready' && linked.length === 0 && <Typography variant="body2" color="text.secondary">{t('none')}</Typography>}

      {linked.length > 0 && (
        <Box sx={{ height: 240, width: '100%' }}>
          {series === null
            ? <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}><CircularProgress size={22} /></Box>
            : (
              <ChartContainer>
                <AreaChart data={data} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                  <defs>
                    {linked.map((n, i) => (
                      <linearGradient key={n.node} id={`k8s-hist-${i}`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={NODE_COLORS[i % NODE_COLORS.length]} stopOpacity={0.25} />
                        <stop offset="95%" stopColor={NODE_COLORS[i % NODE_COLORS.length]} stopOpacity={0.02} />
                      </linearGradient>
                    ))}
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke={c.borderLight} />
                  <XAxis dataKey="time" tickFormatter={fmtTime} tick={{ fontSize: '0.6429rem', fill: c.textMuted }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={40} />
                  <YAxis domain={isPercent(metric) ? [0, 100] : [0, 'auto']} tickFormatter={fmtValue} width={72} tick={{ fontSize: '0.6429rem', fill: c.textMuted }} tickLine={false} axisLine={false} />
                  <RTooltip content={<HistoryTooltip metric={metric} />} wrapperStyle={{ backgroundColor: 'transparent', zIndex: 10 }} />
                  {linked.map((n, i) => (
                    <Area key={n.node} type="monotone" dataKey={n.node} name={n.node} stroke={NODE_COLORS[i % NODE_COLORS.length]} strokeWidth={1.5} fill={`url(#k8s-hist-${i})`} dot={false} connectNulls isAnimationActive={false} />
                  ))}
                </AreaChart>
              </ChartContainer>
            )}
        </Box>
      )}

      {links.state === 'ready' && links.nodes.length > 0 && (
        <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', columnGap: 2, rowGap: 0.5 }}>
          {linked.map((n, i) => (
            <Box key={n.node} sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
              <Box sx={{ width: 10, height: 10, borderRadius: '50%', bgcolor: NODE_COLORS[i % NODE_COLORS.length], flexShrink: 0 }} />
              <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>{n.node}</Typography>
              <Typography variant="caption" color="text.secondary" noWrap>
                {missing.has(n.node) ? t('missing') : t('vmOf', { connection: n.connectionName ?? '', pveNode: n.pveNode ?? '', vmid: n.vmid ?? 0 })}
              </Typography>
            </Box>
          ))}
          {unlinked.map(n => (
            <Box key={n.node} sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, opacity: 0.7 }}>
              <Box component="i" className="ri-link-unlink" sx={{ fontSize: 14, color: 'text.secondary', flexShrink: 0 }} />
              <Typography variant="body2" noWrap>{n.node}</Typography>
              <Typography variant="caption" color="text.secondary" noWrap>{t(`reason.${n.reason ?? 'no_match'}`)}</Typography>
            </Box>
          ))}
        </Box>
      )}
    </Box>
  )
}
