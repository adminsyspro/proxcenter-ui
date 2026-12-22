'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { Box, Paper, Typography, useTheme, Skeleton, Stack, ToggleButton, ToggleButtonGroup } from '@mui/material'
import { Area, AreaChart, CartesianGrid, Tooltip as RTooltip, XAxis, YAxis } from 'recharts'

import ChartContainer from '@/components/ChartContainer'
import { useVisibleInterval } from '@/hooks/usePageVisibility'

import { RRD_TIMEFRAMES, fetchGuestSeries, rrdRefreshMs, type RrdGuest, type RrdTimeframe, type VmSeries } from './myVmsRrd'
import { summarizeVms } from './myVmsInsights'
import MyVmsInsightTable, { type InsightKind } from './MyVmsInsightTable'

export type Metric = 'cpu' | 'ram' | 'net' | 'io'

// One palette per metric: each chart uses shades of its header hue so the
// 4 charts read as distinct families at a glance, and the VM-line colors
// stay tonally consistent with the colored tooltip header. ~16 distinct
// shades per palette; cycles for larger vDCs.
const VM_COLORS_BY_METRIC: Record<Metric, string[]> = {
  // CPU — orange / warm
  cpu: [
    '#f97316', '#fb923c', '#ea580c', '#c2410c', '#fdba74', '#9a3412',
    '#f59e0b', '#fbbf24', '#d97706', '#b45309', '#fcd34d', '#92400e',
    '#ef4444', '#dc2626', '#f87171', '#7c2d12',
  ],
  // RAM — blue / cyan
  ram: [
    '#3b82f6', '#60a5fa', '#2563eb', '#1d4ed8', '#93c5fd', '#1e40af',
    '#0ea5e9', '#38bdf8', '#0284c7', '#0369a1', '#7dd3fc', '#075985',
    '#06b6d4', '#22d3ee', '#0891b2', '#155e75',
  ],
  // Network — green / lime
  net: [
    '#22c55e', '#4ade80', '#16a34a', '#15803d', '#86efac', '#166534',
    '#10b981', '#34d399', '#059669', '#047857', '#6ee7b7', '#065f46',
    '#84cc16', '#a3e635', '#65a30d', '#3f6212',
  ],
  // Disk I/O — purple / magenta
  io: [
    '#a855f7', '#c084fc', '#9333ea', '#7e22ce', '#d8b4fe', '#6b21a8',
    '#8b5cf6', '#a78bfa', '#7c3aed', '#6d28d9', '#c4b5fd', '#5b21b6',
    '#d946ef', '#e879f9', '#c026d3', '#a21caf',
  ],
}

interface Props {
  connectionIds: string[]
  /** The charts to draw, in this order; all four when absent. */
  metrics?: Metric[]
  /** The per-VM table under the charts, from the same data. */
  table?: InsightKind
}

const pad = (n: number) => String(n).padStart(2, '0')

/** The x label of a point: the time within a day, the day and hour over a week or a month, the day over a year. */
export function fmtTime(ts: number, timeframe: RrdTimeframe = 'hour'): string {
  const d = new Date(ts * 1000)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const dm = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`
  if (timeframe === 'hour' || timeframe === 'day') return hm
  if (timeframe === 'year') return dm
  return `${dm} ${pad(d.getHours())}h`
}

/** Label key of each timeframe: the usage history's own for the spans it shares. */
const TIMEFRAME_LABELS: Record<RrdTimeframe, string> = {
  hour: 'myVdc.metrics.range1h',
  day: 'vdcUsageHistory.range24h',
  week: 'vdcUsageHistory.range7d',
  month: 'vdcUsageHistory.range30d',
  year: 'vdcUsageHistory.range12m',
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B/s'
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`
}

/**
 * Reshape per-VM RRD into wide-format rows keyed by timestamp.
 * Each column is `${vmKey}_${metric}`, allowing one Line per VM per metric.
 */
function reshape(vms: VmSeries[], timeframe: RrdTimeframe): { rows: any[]; vmIndex: Array<{ key: string; name: string }> } {
  const tsSet = new Set<number>()
  const byVm: Record<string, Map<number, { cpu: number | null; ram: number | null; net: number; io: number }>> = {}

  for (const vm of vms) {
    const m = new Map<number, { cpu: number | null; ram: number | null; net: number; io: number }>()
    for (const p of vm.raw || []) {
      const t = Number(p?.time)
      if (!Number.isFinite(t)) continue
      const cpuRaw = Number(p?.cpu)
      const cpuPct = Number.isFinite(cpuRaw) ? Math.max(0, Math.min(100, cpuRaw <= 1.5 ? cpuRaw * 100 : cpuRaw)) : null
      const memRaw = Number(p?.mem ?? p?.memused ?? 0)
      const maxMem = Number(p?.maxmem ?? p?.memtotal ?? 0)
      let ramPct: number | null = null
      if (memRaw <= 1.5 && memRaw > 0) ramPct = Math.max(0, Math.min(100, memRaw * 100))
      else if (maxMem > 0) ramPct = Math.max(0, Math.min(100, (memRaw / maxMem) * 100))
      const net = Number(p?.netin ?? 0) + Number(p?.netout ?? 0)
      const io = Number(p?.diskread ?? 0) + Number(p?.diskwrite ?? 0)
      m.set(t, { cpu: cpuPct, ram: ramPct, net, io })
      tsSet.add(t)
    }
    if (m.size > 0) byVm[vm.key] = m
  }

  // Only include VMs that have at least one usable point.
  const vmIndex = vms.filter(v => byVm[v.key]).map(v => ({ key: v.key, name: v.name }))
  const sortedTs = [...tsSet].sort((a, b) => a - b)

  const rows = sortedTs.map(ts => {
    const row: any = { t: fmtTime(ts, timeframe), ts }
    for (const v of vmIndex) {
      const point = byVm[v.key].get(ts)
      row[`${v.key}_cpu`] = point?.cpu == null ? null : Math.round(point.cpu)
      row[`${v.key}_ram`] = point?.ram == null ? null : Math.round(point.ram)
      row[`${v.key}_net`] = point?.net ?? null
      row[`${v.key}_io`] = point?.io ?? null
    }
    return row
  })

  return { rows, vmIndex }
}

interface MetricSpec {
  metric: Metric
  title: string
  icon: string
  headerBg: string
  yDomain: [number | string, number | string]
  yFormatter: (v: number) => string
  valueFormatter: (v: number) => string
  /** The tooltip line standing for the VMs at zero: "8 other VMs at 0 B/s". */
  zeroLabel: (count: number) => string
}

export function MetricTooltip({ active, payload, label, isDark, spec }: any) {
  if (!active || !payload?.length) return null
  const tooltipBg = isDark ? '#1e293b' : '#fff'
  const tooltipBorder = isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.12)'
  const tooltipText = isDark ? 'rgba(255,255,255,0.9)' : 'rgba(0,0,0,0.85)'
  // Busiest first. The VMs at zero lie on the axis, under one another: one
  // line counts them instead of a list the chart does not show.
  const visible = (payload as any[])
    .filter(e => e.value != null)
    .sort((a, b) => Number(b.value) - Number(a.value))
  if (visible.length === 0) return null
  const nonZero = visible.filter(e => Number(e.value) > 0)
  const zeros = visible.length - nonZero.length
  return (
    <div style={{
      background: tooltipBg, border: `1px solid ${tooltipBorder}`, borderRadius: 6,
      overflow: 'hidden', fontSize: 10, minWidth: 160, color: tooltipText,
      boxShadow: isDark ? '0 6px 16px rgba(0,0,0,0.5)' : '0 6px 16px rgba(0,0,0,0.12)',
    }}>
      <div style={{
        background: spec.headerBg, color: '#fff', padding: '4px 8px',
        fontWeight: 700, fontSize: 10, display: 'flex', alignItems: 'center', gap: 6,
      }}>
        <i className={spec.icon} style={{ fontSize: 11 }} />
        <span style={{ textTransform: 'uppercase', letterSpacing: 0.5 }}>{spec.title}</span>
        {label && (
          <span style={{ fontWeight: 400, opacity: 0.85, marginLeft: 'auto' }}>{label}</span>
        )}
      </div>
      <div style={{ padding: '4px 8px', maxHeight: 220, overflowY: 'auto' }}>
        {nonZero.map((entry) => (
          <div key={entry.dataKey} style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: entry.color, flexShrink: 0 }} />
            <span style={{
              flex: 1, color: tooltipText,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 180,
            }}>{entry.name}</span>
            <span style={{ fontWeight: 700, fontFamily: '"JetBrains Mono", monospace' }}>
              {spec.valueFormatter(Number(entry.value))}
            </span>
          </div>
        ))}
        {zeros > 0 && (
          <div style={{ marginTop: nonZero.length ? 4 : 2, opacity: 0.7 }}>{spec.zeroLabel(zeros)}</div>
        )}
      </div>
    </div>
  )
}

interface ChartCardProps {
  spec: MetricSpec
  rows: any[]
  vmIndex: Array<{ key: string; name: string }>
  loading: boolean
  empty: boolean
  /** Controls on the right of the title: the period selector. */
  actions?: ReactNode
}

function ChartCard({ spec, rows, vmIndex, loading, empty, actions }: ChartCardProps) {
  const t = useTranslations()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const gridColor = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)'
  const axisColor = isDark ? 'rgba(255,255,255,0.5)' : 'rgba(0,0,0,0.5)'

  return (
    <Paper variant="outlined" sx={{ p: 2, display: 'flex', flexDirection: 'column', minHeight: 240 }}>
      <Stack direction="row" sx={{ alignItems: 'center', mb: 1 }} spacing={1}>
        <i className={spec.icon} style={{ fontSize: 16, opacity: 0.8 }} />
        <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>{spec.title}</Typography>
        <Box sx={{ flex: 1 }} />
        {!loading && !empty && (
          <Typography variant="caption" sx={{ opacity: 0.6, whiteSpace: 'nowrap' }}>
            {t('myVdc.metrics.vmCount', { count: vmIndex.length })}
          </Typography>
        )}
        {actions}
      </Stack>
      <Box sx={{ flex: 1, minHeight: 180 }}>
        {loading ? (
          <Skeleton variant="rectangular" height="100%" sx={{ borderRadius: 1 }} />
        ) : empty ? (
          <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('myVdc.metrics.noData')}</Typography>
          </Box>
        ) : (
          <ChartContainer height={180}>
            <AreaChart data={rows} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
              <defs>
                {vmIndex.map((v, i) => {
                  const palette = VM_COLORS_BY_METRIC[spec.metric]
                  const color = palette[i % palette.length]
                  const gradId = `myvdc-grad-${spec.metric}-${i}`
                  // Top opacity scales down with VM count so 30 VMs don't stack
                  // into a muddy block. Floor at 0.08 keeps a visible tint.
                  const topOpacity = Math.max(0.08, Math.min(0.45, 1.4 / Math.max(1, vmIndex.length)))
                  return (
                    <linearGradient key={gradId} id={gradId} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={color} stopOpacity={topOpacity} />
                      <stop offset="100%" stopColor={color} stopOpacity={0} />
                    </linearGradient>
                  )
                })}
              </defs>
              <CartesianGrid stroke={gridColor} strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="t" tick={{ fill: axisColor, fontSize: 10 }} stroke={axisColor} minTickGap={32} />
              <YAxis
                tick={{ fill: axisColor, fontSize: 10 }}
                stroke={axisColor}
                width={55}
                tickFormatter={spec.yFormatter}
                domain={spec.yDomain}
              />
              <RTooltip content={<MetricTooltip isDark={isDark} spec={spec} />} />
              {vmIndex.map((v, i) => {
                const palette = VM_COLORS_BY_METRIC[spec.metric]
                const color = palette[i % palette.length]
                const gradId = `myvdc-grad-${spec.metric}-${i}`
                return (
                  <Area
                    key={v.key}
                    type="monotone"
                    dataKey={`${v.key}_${spec.metric}`}
                    name={v.name}
                    stroke={color}
                    strokeWidth={1.5}
                    fill={`url(#${gradId})`}
                    fillOpacity={1}
                    dot={false}
                    isAnimationActive={false}
                    connectNulls
                  />
                )
              })}
            </AreaChart>
          </ChartContainer>
        )}
      </Box>
    </Paper>
  )
}

/**
 * Per-VM consumption charts for the vDC: one line per VM in each of CPU%,
 * RAM%, network (in+out), disk I/O (read+write) over a chosen period, the
 * last hour by default.
 * The guest list comes from the inventory stream; the RRD of every guest is
 * read once the stream is done, in one batch per connection, and refreshed
 * while the tab is visible.
 */
export default function MyVmsMetricsCharts({ connectionIds, metrics, table }: Props) {
  const t = useTranslations()
  // null until the inventory stream is done: the RRD is read for the whole list.
  const [guests, setGuests] = useState<RrdGuest[] | null>(null)
  const [perVm, setPerVm] = useState<VmSeries[]>([])
  const [loading, setLoading] = useState(true)
  const [timeframe, setTimeframe] = useState<RrdTimeframe>('hour')

  useEffect(() => {
    if (connectionIds.length === 0) {
      setGuests([])
      return
    }
    setLoading(true)
    const accepted = new Set(connectionIds)
    const found: RrdGuest[] = []
    const src = new EventSource('/api/v1/inventory/stream')

    const onCluster = (ev: MessageEvent) => {
      try {
        const cluster = JSON.parse(ev.data)
        if (!accepted.has(cluster.id)) return
        for (const n of cluster.nodes ?? []) {
          for (const g of n.guests ?? []) {
            found.push({
              vmid: g.vmid,
              name: g.name ?? String(g.vmid),
              type: g.type ?? 'qemu',
              node: n.node,
              template: !!g.template,
              connId: cluster.id,
              status: g.status,
              maxcpu: g.maxcpu,
              maxmem: g.maxmem,
              // Every disk of the guest when the inventory knows it, the boot disk otherwise.
              diskBytes: Math.max(Number(g.diskTotal) || 0, Number(g.maxdisk) || 0),
            })
          }
        }
      } catch {}
    }
    // An interrupted stream still charts the clusters it sent.
    const onEnd = () => { src.close(); setGuests([...found]) }

    src.addEventListener('cluster', onCluster)
    src.addEventListener('done', onEnd)
    src.addEventListener('error', onEnd)

    return () => {
      src.removeEventListener('cluster', onCluster)
      src.removeEventListener('done', onEnd)
      src.removeEventListener('error', onEnd)
      src.close()
    }
  }, [connectionIds])

  // A refresh replaces the one still running, so a late answer never lands.
  const inFlight = useRef<AbortController | null>(null)

  const refresh = useCallback(async () => {
    if (!guests) return
    inFlight.current?.abort()
    const controller = new AbortController()
    inFlight.current = controller
    const series = await fetchGuestSeries(guests, controller.signal, timeframe)
    if (controller.signal.aborted) return
    setPerVm(series)
    setLoading(false)
  }, [guests, timeframe])

  useEffect(() => { void refresh() }, [refresh])
  useEffect(() => () => inFlight.current?.abort(), [])
  useVisibleInterval(() => { void refresh() }, rrdRefreshMs(timeframe))

  const { rows, vmIndex } = useMemo(() => reshape(perVm, timeframe), [perVm, timeframe])
  const empty = !loading && vmIndex.length === 0
  const insights = useMemo(() => (table ? summarizeVms(perVm) : []), [perVm, table])

  const specs: MetricSpec[] = useMemo(() => [
    {
      metric: 'cpu',
      zeroLabel: (count: number) => t('myVdc.metrics.zeroVms', { count, value: '0%' }),
      title: t('myVdc.metrics.cpuTitle'),
      icon: 'ri-cpu-line',
      headerBg: '#f97316',
      yDomain: [0, 100],
      yFormatter: (v: number) => `${v}%`,
      valueFormatter: (v: number) => `${v}%`,
    },
    {
      metric: 'ram',
      zeroLabel: (count: number) => t('myVdc.metrics.zeroVms', { count, value: '0%' }),
      title: t('myVdc.metrics.ramTitle'),
      icon: 'ri-ram-2-line',
      headerBg: '#3b82f6',
      yDomain: [0, 100],
      yFormatter: (v: number) => `${v}%`,
      valueFormatter: (v: number) => `${v}%`,
    },
    {
      metric: 'net',
      zeroLabel: (count: number) => t('myVdc.metrics.zeroVms', { count, value: fmtBytes(0) }),
      title: t('myVdc.metrics.netTitle'),
      icon: 'ri-arrow-up-down-line',
      headerBg: '#22c55e',
      yDomain: ['auto', 'auto'],
      yFormatter: fmtBytes,
      valueFormatter: fmtBytes,
    },
    {
      metric: 'io',
      zeroLabel: (count: number) => t('myVdc.metrics.zeroVms', { count, value: fmtBytes(0) }),
      title: t('myVdc.metrics.ioTitle'),
      icon: 'ri-hard-drive-2-line',
      headerBg: '#a855f7',
      yDomain: ['auto', 'auto'],
      yFormatter: fmtBytes,
      valueFormatter: fmtBytes,
    },
  ], [t])
  const shown = metrics ? metrics.map(m => specs.find(s => s.metric === m)).filter((s): s is MetricSpec => !!s) : specs

  // One period for every chart of the tab, in the header of the last one: the
  // top right corner of the block, like the usage history, with no row of its own.
  const periodSelector = (
    <ToggleButtonGroup
      size="small"
      exclusive
      value={timeframe}
      aria-label={t('myVdc.metrics.rangeLabel')}
      onChange={(_e, v: RrdTimeframe | null) => {
        if (v && v !== timeframe) {
          setLoading(true)
          setTimeframe(v)
        }
      }}
    >
      {RRD_TIMEFRAMES.map(tf => (
        <ToggleButton key={tf} value={tf} sx={{ px: 1.25, py: 0.25, textTransform: 'none' }}>
          {t(TIMEFRAME_LABELS[tf])}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  )

  return (
    <Stack spacing={2}>
      {/* A chart alone takes the whole width. */}
      <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: '1fr', md: shown.length > 1 ? '1fr 1fr' : '1fr' } }}>
        {shown.map((spec, i) => (
          <ChartCard
            key={spec.metric}
            spec={spec}
            rows={rows}
            vmIndex={vmIndex}
            loading={loading}
            empty={empty}
            actions={i === shown.length - 1 ? periodSelector : undefined}
          />
        ))}
      </Box>
      {table && (
        <MyVmsInsightTable
          kind={table}
          insights={insights}
          loading={loading}
          periodLabel={t(TIMEFRAME_LABELS[timeframe])}
          shortPeriod={timeframe === 'hour' || timeframe === 'day'}
        />
      )}
    </Stack>
  )
}
