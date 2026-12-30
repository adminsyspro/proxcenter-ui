'use client'
import { useEffect, useState } from 'react'
import { Alert, Box, Button, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'
import { PERIODS, type Period, type WorkloadKind } from '@/lib/k8s/metrics/promql'
import type { Marker, PodSeries, Resources, WorkloadSeries } from '@/lib/k8s/metrics/series'
import { MetricsChart, type Mark, type Threshold } from './MetricsChart'
import { MetricsSourceDialog } from './MetricsSourceDialog'
import { formatOf } from './format'

/** The workload series drawn for each view and resource. */
const SERIES_OF = { total: { cpu: 'cpuSum', memory: 'memSum' }, pods: { cpu: 'cpuByPod', memory: 'memByPod' } } as const

const SMALL_TOGGLE = { '& .MuiToggleButton-root': { px: 1, py: 0.25, fontSize: '0.75rem', textTransform: 'none' } }

type Answer = (Partial<PodSeries> & Partial<WorkloadSeries> & { sharedSource?: boolean; error?: string }) | null
type Load = { state: 'loading' } | { state: 'failed' } | { state: 'ready'; value: NonNullable<Answer> }
/** An answer with the request it belongs to: an older one reads as loading. */
type Keyed = { key: string; load: Load }

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', bgcolor: 'background.paper', p: 1.5, display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
      <Typography sx={{ fontSize: '0.8125rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4, opacity: 0.8 }}>{title}</Typography>
      {children}
    </Box>
  )
}

/**
 * The Metrics tab of a pod or a workload: CPU and memory over 1 h to 7 d read
 * in the cluster's Prometheus, with requests, limits, restarts and
 * out-of-memory kills; each metrics problem explained in its own words.
 */
export function MetricsTab({ clusterId, kind, namespace, name, canManage = false, onOpenHelm }: {
  clusterId: string
  kind: 'pod' | WorkloadKind
  namespace: string
  name: string
  canManage?: boolean
  onOpenHelm?: () => void
}) {
  const t = useTranslations('kubernetes.metrics')
  const [period, setPeriod] = useState<Period>('1h')
  const [view, setView] = useState<'total' | 'pods'>('total')
  const [answer, setAnswer] = useState<Keyed | null>(null)
  const [sourceOpen, setSourceOpen] = useState(false)
  const [tick, setTick] = useState(0)

  const qs = `kind=${encodeURIComponent(kind)}&namespace=${encodeURIComponent(namespace)}&name=${encodeURIComponent(name)}&period=${period}`
  const key = `${clusterId}?${qs}#${tick}`
  useEffect(() => {
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/metrics/series?${qs}`, { signal: ac.signal })
      .then(async r => {
        const body = (await r.json().catch(() => null)) as Answer
        setAnswer({ key, load: r.ok && body ? { state: 'ready', value: body } : { state: 'failed' } })
      })
      .catch(() => { if (!ac.signal.aborted) setAnswer({ key, load: { state: 'failed' } }) })
    return () => ac.abort()
  }, [clusterId, qs, key])
  const load: Load = answer?.key === key ? answer.load : { state: 'loading' }

  const toolbar = (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
      <ToggleButtonGroup size="small" exclusive value={period} onChange={(_, v) => v && setPeriod(v)} sx={SMALL_TOGGLE}>
        {PERIODS.map(p => <ToggleButton key={p} value={p}>{t(`period.${p}`)}</ToggleButton>)}
      </ToggleButtonGroup>
      {kind !== 'pod' && (
        <ToggleButtonGroup size="small" exclusive value={view} onChange={(_, v) => v && setView(v)} sx={SMALL_TOGGLE}>
          <ToggleButton value="total">{t('total')}</ToggleButton>
          <ToggleButton value="pods">{t('byPod')}</ToggleButton>
        </ToggleButtonGroup>
      )}
      {canManage && (
        <Button size="small" variant="outlined" color="inherit" startIcon={<i className="ri-settings-3-line" />} onClick={() => setSourceOpen(true)} sx={{ ml: 'auto' }}>
          {t('sourceButton')}
        </Button>
      )}
    </Box>
  )

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 1 }}>
      {toolbar}
      {load.state === 'loading' && <K8sLoading />}
      {load.state === 'failed' && <Alert severity="warning">{t('error.generic')}</Alert>}
      {load.state === 'ready' && <Body value={load.value} kind={kind} period={period} view={view} onOpenHelm={onOpenHelm} />}
      {canManage && sourceOpen && (
        <MetricsSourceDialog open={sourceOpen} clusterId={clusterId} onClose={() => setSourceOpen(false)} onSaved={() => { setSourceOpen(false); setTick(n => n + 1) }} />
      )}
    </Box>
  )
}

function Body({ value, kind, period, view, onOpenHelm }: { value: NonNullable<Answer>; kind: 'pod' | WorkloadKind; period: Period; view: 'total' | 'pods'; onOpenHelm?: () => void }) {
  const t = useTranslations('kubernetes.metrics')
  if (value.error) {
    const known = ['no_prometheus', 'no_cadvisor', 'unreachable', 'forbidden', 'timeout', 'bad_answer', 'config', 'not_found', 'tls', 'blocked', 'too_large'].includes(value.error)
    return (
      <Alert
        severity={value.error === 'no_prometheus' || value.error === 'no_cadvisor' ? 'info' : 'warning'}
        action={value.error === 'no_prometheus' && onOpenHelm ? <Button size="small" color="inherit" onClick={onOpenHelm}>{t('openHelm')}</Button> : undefined}
      >
        {t(known ? `error.${value.error}` : 'error.generic')}
      </Alert>
    )
  }
  const marks: Mark[] = [
    ...(value.restarts ?? []).map((m: Marker) => ({ at: m.at, tone: 'restart' as const, label: t('markRestart', { container: m.container, pod: m.pod }) })),
    ...(value.ooms ?? []).map((m: Marker) => ({ at: m.at, tone: 'oom' as const, label: t('markOom', { container: m.container, pod: m.pod }) })),
  ]
  const counts = (
    <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
      {(value.restarts?.length ?? 0) > 0 && <Typography variant="caption" sx={{ color: 'warning.main', fontWeight: 600 }}>{t('restarts', { count: value.restarts!.length })}</Typography>}
      {(value.ooms?.length ?? 0) > 0 && <Typography variant="caption" sx={{ color: 'error.main', fontWeight: 600 }}>{t('ooms', { count: value.ooms!.length })}</Typography>}
    </Box>
  )
  const notes = (
    <>
      {value.sharedSource && <Alert severity="warning">{t('shared')}</Alert>}
      {value.olderRevisions && <Alert severity="info">{t('olderRevisions')}</Alert>}
    </>
  )

  if (kind === 'pod') {
    if (!value.cpu?.length && !value.memory?.length) return <>{notes}<Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('empty')}</Typography></>
    return (
      <>
        {notes}
        {counts}
        {(['cpu', 'memory'] as const).map(unit => (
          <Section key={unit} title={t(unit)}>
            {value[unit]?.length
              ? <MetricsChart series={value[unit]} unit={unit} period={period} thresholds={thresholdsOf(value.requests, value.limits, unit)} marks={marks} />
              : <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>}
            <ContainerLines names={(value[unit] ?? []).map(s => s.name)} requests={value.requests ?? {}} limits={value.limits ?? {}} unit={unit} />
          </Section>
        ))}
      </>
    )
  }

  const empty = !value.cpuSum?.length && !value.memSum?.length && !value.cpuByPod?.length && !value.memByPod?.length
  if (empty) return <>{notes}<Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('noPods')}</Typography></>
  const nameOf = (n: string) => (n === 'others' || n === 'total' ? t(n) : n)
  return (
    <>
      {notes}
      {counts}
      {(['cpu', 'memory'] as const).map(unit => {
        const requested = value.requestedTotal?.[unit]
        const series = value[SERIES_OF[view][unit]]
        return (
          <Section key={unit} title={t(unit)}>
            {!series?.length && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>}
            {!!series?.length && <MetricsChart
              series={series}
              unit={unit}
              period={period}
              nameOf={nameOf}
              marks={marks}
              thresholds={view === 'total' && requested !== undefined ? [{ value: requested, tone: 'request', label: 'requested' }] : []}
            />}
            {view === 'total' && (
              <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                {requested === undefined ? t('noRequestTotal') : t('requestedTotal', { value: formatOf(unit)(requested) })}
              </Typography>
            )}
          </Section>
        )
      })}
    </>
  )
}

function thresholdsOf(requests: Record<string, Resources> | undefined, limits: Record<string, Resources> | undefined, unit: 'cpu' | 'memory'): Threshold[] {
  const out: Threshold[] = []
  for (const [c, r] of Object.entries(requests ?? {})) if (r[unit] !== undefined) out.push({ value: r[unit]!, tone: 'request', label: c })
  for (const [c, l] of Object.entries(limits ?? {})) if (l[unit] !== undefined) out.push({ value: l[unit]!, tone: 'limit', label: c })
  return out
}

function lineKey(request?: number, limit?: number): 'both' | 'noLimit' | 'noRequest' | 'none' {
  if (request === undefined) return limit === undefined ? 'none' : 'noRequest'
  return limit === undefined ? 'noLimit' : 'both'
}

/** One line per container: its request and limit for this resource, or that it has none. */
function ContainerLines({ names, requests, limits, unit }: { names: string[]; requests: Record<string, Resources>; limits: Record<string, Resources>; unit: 'cpu' | 'memory' }) {
  const t = useTranslations('kubernetes.metrics')
  const fmt = formatOf(unit)
  const containers = [...new Set([...names, ...Object.keys(requests), ...Object.keys(limits)])].filter(Boolean).sort((a, b) => a.localeCompare(b))
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column' }}>
      {containers.map(container => {
        const r = requests[container]?.[unit]
        const l = limits[container]?.[unit]
        const key = lineKey(r, l)
        return (
          <Typography key={container} variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>
            {t(`line.${key}`, { container, request: r === undefined ? '' : fmt(r), limit: l === undefined ? '' : fmt(l) })}
          </Typography>
        )
      })}
    </Box>
  )
}
