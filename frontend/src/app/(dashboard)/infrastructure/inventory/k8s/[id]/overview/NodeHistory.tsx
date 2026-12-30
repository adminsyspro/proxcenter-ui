'use client'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Alert, Box, Skeleton, ToggleButton, ToggleButtonGroup, Tooltip, Typography, useTheme } from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { AreaChart, Area, CartesianGrid, Tooltip as RTooltip, XAxis, YAxis } from 'recharts'
import ChartContainer from '@/components/ChartContainer'
import { widgetColors } from '@/components/dashboard/widgets/themeColors'
import type { NodeVm } from '@/lib/k8s/server/nodeVms'
import { batchesOf, mergeSeries, nodeColor, rrdPathOf, type HistoryMetric } from '@/lib/k8s/overview/nodeHistory'
import { formatBytes } from '@/lib/k8s/metrics'
import type { RrdTimeframe } from '@/lib/metrics/rrdRange'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { getVmIcon } from '../../../components/TreeIcons'

const METRICS: HistoryMetric[] = ['cpu', 'ram', 'net', 'disk']
const PERIODS: RrdTimeframe[] = ['hour', 'day', 'week', 'month', 'year']
const SMALL_TOGGLE = { '& .MuiToggleButton-root': { px: 1, py: 0.25, fontSize: '0.75rem', textTransform: 'none' } }

type Links = { state: 'loading' } | { state: 'error' } | { state: 'ready'; nodes: NodeVm[] }
type Series = { node: string; rows: any[] }[]

const isPercent = (m: HistoryMetric) => m === 'cpu' || m === 'ram'
export const METRIC_ICON: Record<HistoryMetric, string> = { cpu: 'ri-cpu-line', ram: 'ri-ram-2-line', net: 'ri-arrow-up-down-line', disk: 'ri-hard-drive-3-line' }

export function formatValue(metric: HistoryMetric, v: number): string {
  return isPercent(metric) ? `${Math.round(v)}%` : `${formatBytes(v)}/s`
}

const CELL = { display: 'flex', alignItems: 'center', gap: 0.5, whiteSpace: 'nowrap', minWidth: 0 } as const

/** The table of a history tooltip: its rows' cells line up in six columns. */
export function NodeTooltipGrid({ children }: { children: ReactNode }) {
  return (
    <Box data-testid="history-grid" style={{ gridTemplateColumns: 'auto auto auto auto auto 1fr' }} sx={{ display: 'grid', columnGap: 1.25, rowGap: 0.25, alignItems: 'center', px: 1, py: 0.5 }}>
      {children}
    </Box>
  )
}

const ICON = 13

/** A tooltip icon: image or font icon, one size for all. */
function Ico({ img, icon, opacity }: { img?: string; icon?: string; opacity?: number }) {
  return img
    ? <img src={img} alt="" width={ICON} height={ICON} style={{ flexShrink: 0, opacity }} />
    : <i className={icon} style={{ fontSize: `${ICON}px`, lineHeight: 1, flexShrink: 0, opacity }} />
}

/**
 * One node in a history tooltip, as a row of the table: colour, Kubernetes
 * node, Proxmox connection, Proxmox node, VM and value, each in its column,
 * with the inventory's icons (a server for the connection, the Proxmox logo
 * for a Proxmox node, the VM's own).
 */
export function NodeTooltipRow({ vm, name, color, value, metric }: { vm?: NodeVm; name: string; color?: string; value: number; metric: HistoryMetric }) {
  const dark = useTheme().palette.mode === 'dark'
  const node = kindByApiKind('node')
  return (
    <Box data-testid="history-row" sx={{ display: 'contents' }}>
      <Box sx={{ width: 6, height: 6, borderRadius: '50%', bgcolor: color }} />
      <Box sx={CELL}><Ico img={node?.iconImg} icon={node?.icon ?? 'ri-server-line'} />{name}</Box>
      <Box sx={{ ...CELL, opacity: 0.8 }}>{vm?.connectionName ? <><Ico icon="ri-server-fill" opacity={0.8} />{vm.connectionName}</> : null}</Box>
      <Box sx={{ ...CELL, opacity: 0.8 }}>{vm?.pveNode ? <><Ico img={dark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} />{vm.pveNode}</> : null}</Box>
      <Box sx={{ ...CELL, opacity: 0.8 }}>{vm?.vmid ? <><Ico icon={getVmIcon(vm.type ?? 'qemu')} />{`${vm.type === 'lxc' ? 'CT' : 'VM'} ${vm.vmid}`}</> : null}</Box>
      <Box sx={{ fontWeight: 700, textAlign: 'right', pl: 1 }}>{formatValue(metric, value)}</Box>
    </Box>
  )
}

/** The head of a history tooltip: metric and time. */
export function TooltipHead({ metric, label }: { metric: HistoryMetric; label: unknown }) {
  const t = useTranslations('kubernetes.explorer.overview.history')
  const locale = useLocale()
  const c = widgetColors(useTheme().palette.mode === 'dark')
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, px: 1, py: 0.25, bgcolor: c.surfaceActive, fontWeight: 700 }}>
      <Box component="i" className={METRIC_ICON[metric]} />
      {t(`metric.${metric}`)}
      <Box component="span" sx={{ ml: 'auto', pl: 2, fontWeight: 400, opacity: 0.8 }}>{new Date(Number(label) * 1000).toLocaleString(locale)}</Box>
    </Box>
  )
}

/** What the graph leaves out, and why, behind an icon beside the title: never a legend under it. */
export function NotGraphedHint({ items }: { items: string[] }) {
  const t = useTranslations('kubernetes.explorer.overview.history')
  if (!items.length) return null
  return (
    <Tooltip title={<Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.25 }}><b>{t('notGraphedTitle', { count: items.length })}</b>{items.map(x => <span key={x}>{x}</span>)}</Box>}>
      <Box component="i" className="ri-information-line" aria-label={`${t('notGraphed')}: ${items.join('; ')}`} sx={{ fontSize: 16, color: 'text.secondary', cursor: 'help' }} />
    </Tooltip>
  )
}

/** The chart's tooltip, on the dashboard's model: metric and time, then each node, the busiest first, with its VM and value. */
export function HistoryTooltip({ active, payload, label, metric, vms }: {
  active?: boolean
  payload?: ReadonlyArray<{ dataKey?: unknown; name?: unknown; value?: unknown; color?: string }>
  label?: unknown
  metric: HistoryMetric
  vms: ReadonlyMap<string, NodeVm>
}) {
  const c = widgetColors(useTheme().palette.mode === 'dark')
  if (!active || !payload?.length) return null
  const rows = [...payload].sort((a, b) => Number(b.value) - Number(a.value))
  return (
    <Box sx={{ bgcolor: c.tooltipBg, border: `1px solid ${c.tooltipBorder}`, borderRadius: '6px', overflow: 'hidden', fontSize: '0.7143rem', minWidth: 160, color: c.tooltipText }}>
      <TooltipHead metric={metric} label={label} />
      <NodeTooltipGrid>
        {rows.map(e => (
          <NodeTooltipRow key={String(e.dataKey)} vm={vms.get(String(e.dataKey))} name={String(e.name)} color={e.color} value={Number(e.value)} metric={metric} />
        ))}
      </NodeTooltipGrid>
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
  const vms = useMemo(() => new Map(linked.map(n => [n.node, n])), [linked])
  const notGraphed = [
    ...unlinked.map(n => `${n.node}, ${t(`reason.${n.reason ?? 'no_match'}`)}`),
    ...(series ?? []).filter(s => s.rows.length === 0).map(s => `${s.node}, ${t('missing')}`),
  ]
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
        {linked.length > 0 && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('nodeCount', { count: linked.length })}</Typography>}
        <NotGraphedHint items={notGraphed} />
        <Box sx={{ flex: 1 }} />
        <ToggleButtonGroup size="small" exclusive value={metric} onChange={(_, v) => v && setMetric(v)} sx={SMALL_TOGGLE}>
          {METRICS.map(m => <ToggleButton key={m} value={m}>{t(`metric.${m}`)}</ToggleButton>)}
        </ToggleButtonGroup>
        <ToggleButtonGroup size="small" exclusive value={period} onChange={(_, v) => v && setPeriod(v)} sx={SMALL_TOGGLE}>
          {PERIODS.map(p => <ToggleButton key={p} value={p}>{t(`period.${p}`)}</ToggleButton>)}
        </ToggleButtonGroup>
      </Box>

      {links.state === 'loading' && <Skeleton variant="rounded" height={240} aria-busy="true" />}
      {links.state === 'error' && <Alert severity="warning">{t('error')}</Alert>}
      {links.state === 'ready' && linked.length === 0 && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('none')}</Typography>}

      {linked.length > 0 && (
        <Box sx={{ height: 240, width: '100%' }}>
          {series === null
            ? <Skeleton variant="rounded" height="100%" aria-busy="true" />
            : (
              <ChartContainer>
                <AreaChart data={data} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                  <defs>
                    {linked.map((n, i) => (
                      <linearGradient key={n.node} id={`k8s-hist-${i}`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={nodeColor(i)} stopOpacity={0.25} />
                        <stop offset="95%" stopColor={nodeColor(i)} stopOpacity={0.02} />
                      </linearGradient>
                    ))}
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke={c.borderLight} />
                  <XAxis dataKey="time" tickFormatter={fmtTime} tick={{ fontSize: '0.6429rem', fill: c.textMuted }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={40} />
                  <YAxis domain={isPercent(metric) ? [0, 100] : [0, 'auto']} tickFormatter={fmtValue} width={72} tick={{ fontSize: '0.6429rem', fill: c.textMuted }} tickLine={false} axisLine={false} />
                  <RTooltip content={<HistoryTooltip metric={metric} vms={vms} />} wrapperStyle={{ backgroundColor: 'transparent', zIndex: 10 }} />
                  {linked.map((n, i) => (
                    <Area key={n.node} type="monotone" dataKey={n.node} name={n.node} stroke={nodeColor(i)} strokeWidth={1.5} fill={`url(#k8s-hist-${i})`} dot={false} connectNulls isAnimationActive={false} />
                  ))}
                </AreaChart>
              </ChartContainer>
            )}
        </Box>
      )}

    </Box>
  )
}
