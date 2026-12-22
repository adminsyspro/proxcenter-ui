'use client'
import { useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Chip, FormControlLabel, InputAdornment, Switch, TextField, ToggleButton, ToggleButtonGroup, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import type { TimelineEntry } from '@/lib/k8s/server/timeline'
import {
  PERIODS, density, lanesOf, matches, slotCount, sourceCounts, type PeriodKey, type SourceFilter, type Span,
} from '@/lib/k8s/timeline/model'
import type { K8sResourceKind, ResourceListItem } from '@/lib/k8s/types'
import { ActivityBar } from './timeline/ActivityBar'
import { HistoryList } from './timeline/HistoryList'
import { LANE_LABEL_WIDTH, TimelineLanes } from './timeline/TimelineLanes'
import { useTimeFormat } from './timeline/useEntryText'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'

const PAGE_SIZE = 25
const AUTO_MS = 30_000
const TICKS = 4
const SOURCES: SourceFilter[] = ['all', 'event', 'rollout', 'action']
const PERIOD_KEYS = Object.keys(PERIODS) as PeriodKey[]

/** What one read brought, with the period it covers (the buttons may already show the next one). */
interface Loaded {
  period: PeriodKey
  entries: TimelineEntry[]
  partial: boolean
  storedUnavailable: boolean
  liveUnavailable: boolean
  truncated: boolean
  retentionDays: number | null
  since: number
  until: number
}

/** A span kept on the activity bar, in absolute time; `to` null runs up to now. */
interface PickedSpan { from: number; to: number | null }

const OPEN_END = '9999-12-31T00:00:00Z'

/**
 * History of the cluster over a period: events (stored by the orchestrator and
 * read live), rollout revisions and ProxCenter actions, as a list or a timeline
 * with one line per resource; an activity bar on top keeps a time span.
 */
export function HistoryView({
  clusterId, namespace, refreshTick = 0, onOpenResource,
}: {
  clusterId: string
  namespace?: string
  refreshTick?: number
  onOpenResource?: (kind: K8sResourceKind, item: ResourceListItem) => void
}) {
  const t = useTranslations('kubernetes.history')
  const [period, setPeriod] = useState<PeriodKey>('24h')
  const [mode, setMode] = useState<'list' | 'chart'>('list')
  const [data, setData] = useState<Loaded | null>(null)
  const [error, setError] = useState(false)
  const [source, setSource] = useState<SourceFilter>('all')
  const [problemsOnly, setProblemsOnly] = useState(false)
  const [search, setSearch] = useState('')
  const [picked, setPicked] = useState<PickedSpan | null>(null)
  const [auto, setAuto] = useState(false)
  const [autoTick, setAutoTick] = useState(0)
  const [page, setPage] = useState(1)
  // Slots and labels follow the period of the data on screen until the next read arrives.
  const shownPeriod = data?.period ?? period
  const format = useTimeFormat(shownPeriod)
  const p = PERIODS[shownPeriod]

  useEffect(() => {
    if (!auto) return
    // A hidden page is not read again; it is when it shows again, at the next tick.
    const id = setInterval(() => { if (!document.hidden) setAutoTick(n => n + 1) }, AUTO_MS)
    return () => clearInterval(id)
  }, [auto])

  useEffect(() => {
    const ac = new AbortController()
    setError(false)
    const qs = new URLSearchParams({ period })
    if (namespace) qs.set('namespace', namespace)
    fetch(`/api/v1/k8s/clusters/${clusterId}/history?${qs.toString()}`, { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (!res.ok || !body) {
          setError(true)
          setData(d => d ?? { period, entries: [], partial: false, storedUnavailable: false, liveUnavailable: false, truncated: false, retentionDays: null, since: 0, until: 0 })
          return
        }
        const until = Date.parse(body.until) || Date.now()
        setData({
          period,
          entries: body.entries ?? [],
          partial: !!body.partial,
          storedUnavailable: !!body.storedUnavailable,
          liveUnavailable: !!body.liveUnavailable,
          truncated: !!body.truncated,
          retentionDays: typeof body.retentionDays === 'number' ? body.retentionDays : null,
          since: Date.parse(body.since) || until - PERIODS[period].ms,
          until,
        })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setError(true) })
    return () => ac.abort()
  }, [clusterId, namespace, period, refreshTick, autoTick])

  // A new period, or another namespace, starts from the whole period.
  useEffect(() => { setPicked(null) }, [period, namespace])

  const spanFrom = picked ? new Date(picked.from).toISOString() : null
  const spanTo = picked ? (picked.to === null ? OPEN_END : new Date(picked.to).toISOString()) : null
  const span: Span | null = useMemo(() => (spanFrom && spanTo ? { from: spanFrom, to: spanTo } : null), [spanFrom, spanTo])

  // The slots the span covers in the period on screen, or none when it left the period.
  const slotRange: [number, number] | null = useMemo(() => {
    if (!picked || !data) return null
    const n = slotCount(p)
    const lo = Math.floor((picked.from - data.since) / p.bucketMs)
    const hi = picked.to === null ? n - 1 : Math.ceil((picked.to - data.since) / p.bucketMs) - 1
    if (hi < 0 || lo > n - 1) return null
    return [Math.max(0, lo), Math.min(n - 1, hi)]
  }, [picked, data, p])

  const pick = ([a, b]: [number, number]) => {
    if (!data) return
    const last = slotCount(p) - 1
    setPicked({ from: data.since + a * p.bucketMs, to: b === last ? null : data.since + (b + 1) * p.bucketMs })
  }

  const entries = useMemo(() => data?.entries ?? [], [data])
  // The counts and the activity bar follow the words and problems filters, not the span or the source.
  const searched = useMemo(() => entries.filter(e => matches(e, { source: 'all', problemsOnly, search, span: null })), [entries, problemsOnly, search])
  const filtered = useMemo(() => searched.filter(e => matches(e, { source, problemsOnly: false, search: '', span })), [searched, source, span])
  const counts = useMemo(() => sourceCounts(searched.filter(e => matches(e, { source: 'all', problemsOnly: false, search: '', span }))), [searched, span])
  const slots = useMemo(() => (data ? density(searched.filter(e => source === 'all' || e.source === source), data.since, p) : []), [searched, source, data, p])
  const groups = useMemo(() => (data ? lanesOf(filtered, data.since, p) : []), [filtered, data, p])

  useEffect(() => { setPage(1) }, [source, problemsOnly, search, spanFrom, spanTo, namespace, period])
  // When the period was cut, the slots before its oldest entry are not covered.
  const coveredFrom = data?.truncated && entries.length > 0 ? Date.parse(entries.at(-1)!.at) : undefined

  const openResource = (kind: string, name: string, ns?: string) => {
    const kd = kindByApiKind(kind)
    if (!kd || !onOpenResource) return
    onOpenResource(kd.apiKind, { kind: kd.apiKind, name, namespace: ns, uid: '', createdAt: '', summary: {} })
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
        <ToggleButtonGroup size="small" exclusive value={period} aria-label={t('periodLabel')} onChange={(_, v) => { if (v) setPeriod(v) }}>
          {PERIOD_KEYS.map(k => (
            <ToggleButton key={k} value={k} data-testid={`timeline-period-${k}`} sx={{ px: 1.5, textTransform: 'none' }}>{t(`period.${k}`)}</ToggleButton>
          ))}
        </ToggleButtonGroup>
        <ToggleButtonGroup size="small" exclusive value={mode} aria-label={t('modeLabel')} onChange={(_, v) => { if (v) setMode(v) }}>
          <ToggleButton value="list" data-testid="timeline-mode-list" sx={{ px: 1.5, textTransform: 'none', gap: 0.75 }}>
            <Box component="i" className="ri-list-unordered" sx={{ fontSize: 16 }} />{t('mode.list')}
          </ToggleButton>
          <ToggleButton value="chart" data-testid="timeline-mode-chart" sx={{ px: 1.5, textTransform: 'none', gap: 0.75 }}>
            <Box component="i" className="ri-git-commit-line" sx={{ fontSize: 16 }} />{t('mode.chart')}
          </ToggleButton>
        </ToggleButtonGroup>
        <FormControlLabel control={<Switch size="small" checked={auto} onChange={e => setAuto(e.target.checked)} />} label={t('auto')} />
        <Box sx={{ flex: 1 }} />
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {data?.retentionDays ? t('retentionDays', { days: data.retentionDays }) : t('retention')}
        </Typography>
      </Box>

      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
        <ToggleButtonGroup size="small" exclusive value={source} onChange={(_, v) => { if (v) setSource(v) }}>
          {SOURCES.map(s => (
            <ToggleButton key={s} value={s} sx={{ px: 1.5, textTransform: 'none' }}>{t('filterCount', { label: t(`filter.${s}`), count: counts[s] })}</ToggleButton>
          ))}
        </ToggleButtonGroup>
        <FormControlLabel control={<Switch size="small" checked={problemsOnly} onChange={e => setProblemsOnly(e.target.checked)} />} label={t('problemsOnly')} />
        <TextField
          size="small"
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder={t('search')}
          sx={{ width: 280 }}
          slotProps={{
            htmlInput: { 'aria-label': t('search') },
            input: { startAdornment: <InputAdornment position="start"><Box component="i" className="ri-search-line" sx={{ fontSize: 16 }} /></InputAdornment> },
          }}
        />
        <Box sx={{ flex: 1 }} />
        {span ? (
          <Chip
            size="small"
            label={t('span', { from: format(picked!.from), to: format(picked!.to ?? data?.until ?? Date.now()) })}
            onDelete={() => setPicked(null)}
            deleteIcon={<Box component="i" className="ri-close-line" aria-label={t('clearSpan')} role="button" />}
          />
        ) : data !== null && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('spanHint')}</Typography>}
      </Box>

      {data?.liveUnavailable && <Alert severity="warning">{t('liveUnavailable')}</Alert>}
      {data?.storedUnavailable && <Alert severity="warning">{t('storedUnavailable')}</Alert>}
      {data?.truncated && <Alert severity="info">{t('truncated')}</Alert>}
      {data?.partial && <Alert severity="warning">{t('partial')}</Alert>}
      {error && <Alert severity="error">{t('error')}</Alert>}
      {data === null && !error && <K8sLoading />}

      {data !== null && data.until > 0 && (
        <ActivityBar
          slots={slots} since={data.since} bucketMs={p.bucketMs} picked={slotRange} onPick={pick} format={format} coveredFrom={coveredFrom}
          ticks={TICKS} inset={mode === 'chart' ? LANE_LABEL_WIDTH : 0}
        />
      )}

      {data !== null && !error && filtered.length === 0 && <Typography sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>}

      {data !== null && filtered.length > 0 && (mode === 'list'
        ? <HistoryList entries={filtered} page={page} pageSize={PAGE_SIZE} onPage={setPage} onOpen={onOpenResource ? e => openResource(e.kind, e.name, e.namespace) : undefined} />
        : <TimelineLanes groups={groups} slots={slotCount(p)} gridLines={TICKS} onOpen={onOpenResource ? l => openResource(l.kind, l.name, l.namespace) : undefined} />)}
    </Box>
  )
}
