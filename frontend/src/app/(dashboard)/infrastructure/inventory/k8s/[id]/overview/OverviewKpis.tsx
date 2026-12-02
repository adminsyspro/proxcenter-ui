'use client'
import { Box, Skeleton, Typography, useTheme } from '@mui/material'
import { useTranslations } from 'next-intl'
import CircularGauge from '@/components/dashboard/widgets/CircularGauge'
import { widgetColors } from '@/components/dashboard/widgets/themeColors'
import { healthRatioColor } from '@/lib/k8s/overviewStats'
import { formatBytes, formatCores, utilizationColor } from '@/lib/k8s/metrics'
import type { OverviewKpis as Kpis } from '@/lib/k8s/overview/kpis'

const GREY = '#9e9e9e'

/** Fill of a gauge: a percentage as given, or a count over its total. */
function gaugePct(value: number, max?: number): number {
  if (max === undefined) return value
  return max > 0 ? (value / max) * 100 : 0
}

/** One card on the dashboard's model: gauge, uppercase label, value, one line of detail; grey bars while it loads. */
function Card({ label, icon, gauge, max, color, value, detail, loading = false }: {
  label: string
  icon: string
  gauge: number
  max?: number
  color: string
  value: string
  detail: string
  loading?: boolean
}) {
  const theme = useTheme()
  const c = widgetColors(theme.palette.mode === 'dark')
  return (
    <Box
      role="group"
      aria-label={label}
      aria-busy={loading || undefined}
      sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', bgcolor: 'background.paper', p: 1.5, display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}
    >
      <CircularGauge value={gaugePct(gauge, max)} color={color} trackColor={c.surfaceSubtle} size="4em">
        <Box component="i" className={icon} sx={{ fontSize: '1.1em', color }} />
      </CircularGauge>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography noWrap sx={{ fontSize: '0.7143rem', opacity: 0.65, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5 }}>{label}</Typography>
        {loading ? (
          <>
            <Skeleton variant="text" sx={{ fontSize: '1.2857rem', lineHeight: 1.2, width: '55%' }} />
            <Skeleton variant="text" sx={{ fontSize: '0.7143rem', width: '80%' }} />
          </>
        ) : (
          <>
            <Typography noWrap sx={{ fontSize: '1.2857rem', fontWeight: 800, lineHeight: 1.2, fontFamily: '"JetBrains Mono", monospace' }}>{value}</Typography>
            <Typography noWrap title={detail} sx={{ fontSize: '0.7143rem', opacity: 0.6 }}>{detail}</Typography>
          </>
        )}
      </Box>
    </Box>
  )
}

type CardProps = Omit<Parameters<typeof Card>[0], 'label' | 'icon'>
type T = (key: string, values?: Record<string, string | number>) => string

/** The card of a figure that could not be read, or that is still loading (drawn grey). */
function missing(t: T, loading: boolean): CardProps {
  return { gauge: 0, color: GREY, value: '-', detail: loading ? '' : t('notRead'), loading }
}

function countCard(ready: number, total: number, detail: string): CardProps {
  return { gauge: ready, max: total, color: healthRatioColor({ healthy: ready, total }), value: `${ready} / ${total}`, detail }
}

function podsDetail(t: T, p: NonNullable<Kpis['pods']>): string {
  const parts = [
    p.pending ? t('podsPending', { count: p.pending }) : null,
    p.failed ? t('podsFailed', { count: p.failed }) : null,
    p.succeeded ? t('podsCompleted', { count: p.succeeded }) : null,
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : t('podsAllRunning')
}

function workloadsDetail(t: T, w: NonNullable<Kpis['workloads']>): string {
  if (w.ready < w.total) return t('workloadsNotReady', { count: w.total - w.ready })
  return t('workloadsAllReady')
}

/** Why there is no CPU or memory figure. */
function metricsMissing(t: T, error: string | undefined): string {
  if (error === 'forbidden') return t('metricsForbidden')
  if (error === 'metrics_unavailable') return t('noMetrics')
  return t('metricsError')
}

function cards(t: T, k: Kpis | null): Record<'nodes' | 'pods' | 'workloads' | 'cpu' | 'memory', CardProps> {
  const loading = k === null
  const usage = (pct: number, detail: string): CardProps => ({ gauge: pct, color: utilizationColor(pct), value: `${pct}%`, detail })
  const noMetrics = (): CardProps => {
    if (loading) return missing(t, true)
    return { ...missing(t, false), detail: metricsMissing(t, k?.metricsError) }
  }
  return {
    nodes: k?.nodes ? countCard(k.nodes.ready, k.nodes.total, t('nodesDetail', { version: k.nodes.version || '?' })) : missing(t, loading),
    pods: k?.pods
      ? { ...countCard(k.pods.running, k.pods.total - k.pods.succeeded, podsDetail(t, k.pods)), value: `${k.pods.running} / ${k.pods.total}` }
      : missing(t, loading),
    workloads: k?.workloads
      ? countCard(k.workloads.ready, k.workloads.total, workloadsDetail(t, k.workloads))
      : missing(t, loading),
    cpu: k?.cpu ? usage(k.cpu.pct, t('cpuDetail', { used: formatCores(k.cpu.usedMilli), alloc: formatCores(k.cpu.allocMilli) })) : noMetrics(),
    memory: k?.memory ? usage(k.memory.pct, t('memoryDetail', { used: formatBytes(k.memory.usedBytes), alloc: formatBytes(k.memory.allocBytes) })) : noMetrics(),
  }
}

/** The five KPI cards of a cluster: nodes, pods, workloads, CPU, memory. */
export function OverviewKpis({ kpis }: { kpis: Kpis | null }) {
  const t = useTranslations('kubernetes.explorer.overview.kpi')
  const c = cards(t as T, kpis)
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'repeat(auto-fit, minmax(170px, 1fr))', lg: 'repeat(5, minmax(0, 1fr))' }, gap: 2 }}>
      <Card label={t('nodes')} icon="ri-server-line" {...c.nodes} />
      <Card label={t('pods')} icon="ri-box-3-line" {...c.pods} />
      <Card label={t('workloads')} icon="ri-rocket-2-line" {...c.workloads} />
      <Card label={t('cpu')} icon="ri-cpu-line" {...c.cpu} />
      <Card label={t('memory')} icon="ri-ram-2-line" {...c.memory} />
    </Box>
  )
}
