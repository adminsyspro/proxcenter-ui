'use client'
import { useEffect, useMemo, useState } from 'react'
import { Box, Typography } from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import type { ResourceListItem } from '@/lib/k8s/types'
import type { CertInfo } from '@/lib/k8s/server/certificates'
import {
  certCells, conditionCells, nodeCells, podCells, toneCounts, type Cell, type Tone,
} from '@/lib/k8s/overview/honeycomb'
import { Honeycomb, TONE_COLOR, TONE_ICON } from './Honeycomb'
import { HoneycombSkeleton } from './Skeletons'

const ISSUE_REASONS = new Set(['nodeNotReady', 'nodeCordoned', 'nodePressure', 'crashLoop', 'imagePull', 'oomKilled', 'configError', 'podFailed', 'evicted', 'unschedulable', 'pending', 'restarting'])
const COUNT_ORDER: Tone[] = ['ok', 'warn', 'bad', 'unknown']

type Certs = { state: 'loading' } | { state: 'error' } | { state: 'ready'; certificates: CertInfo[]; apiServerError?: string }

/** One group of the honeycomb: its title, the count of each state, the cells; grey hexagons while they load. */
function Group({ title, cells, empty, note, labelOf, tooltipOf, onOpen, wide = false, loading = false }: {
  title: string
  loading?: boolean
  /** A caption under the cells. */
  note?: string
  cells: Cell[]
  empty?: string
  labelOf: (c: Cell) => string
  tooltipOf: (c: Cell) => React.ReactNode
  onOpen?: (c: Cell) => void
  wide?: boolean
}) {
  const t = useTranslations('kubernetes.explorer.overview.status')
  const counts = toneCounts(cells)
  return (
    <Box
      role="region"
      aria-label={title}
      sx={{
        gridColumn: wide ? { md: 'span 2' } : undefined,
        border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', bgcolor: 'background.paper',
        p: 2, display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0,
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
        <Typography noWrap sx={{ fontSize: '0.8125rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4, opacity: 0.8 }}>{title}</Typography>
        <Box sx={{ flex: 1 }} />
        {COUNT_ORDER.filter(tone => counts[tone] > 0).map(tone => (
          <Box
            key={tone}
            aria-label={t(`count.${tone}`, { count: counts[tone] })}
            sx={{ display: 'flex', alignItems: 'center', gap: 0.25, px: 0.75, borderRadius: 10, border: '1px solid', borderColor: 'divider', fontSize: '0.75rem', fontWeight: 600 }}
          >
            <Box component="i" className={TONE_ICON[tone]} sx={{ color: TONE_COLOR[tone], fontSize: 13 }} />
            {counts[tone]}
          </Box>
        ))}
      </Box>
      {loading && <HoneycombSkeleton />}
      {!loading && (cells.length > 0
        ? <Honeycomb cells={cells} labelOf={labelOf} tooltipOf={tooltipOf} onOpen={onOpen} />
        : <Typography variant="body2" sx={{ color: 'text.secondary' }}>{empty}</Typography>)}
      {note && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{note}</Typography>}
    </Box>
  )
}

/** "Cluster status": nodes, their conditions, pods and certificates as honeycombs. */
export function ClusterStatus({ clusterId, nodes, pods, podsTruncated = false, loading = false, onOpen, onOpenNamespace }: {
  clusterId: string
  /** The node and pod lists are still being read: their groups are drawn grey. */
  loading?: boolean
  /** Null when the list could not be read. */
  nodes: ResourceListItem[] | null
  pods: ResourceListItem[] | null
  /** The pod list stopped at its cap. */
  podsTruncated?: boolean
  onOpen: (kind: 'node' | 'pod', item: ResourceListItem) => void
  /** Pods grouped by namespace: open the pods of one. */
  onOpenNamespace: (namespace: string) => void
}) {
  const t = useTranslations('kubernetes.explorer.overview.status')
  const tCharts = useTranslations('kubernetes.explorer.charts')
  const tIssue = useTranslations('kubernetes.issues.reason')
  const locale = useLocale()
  const [certs, setCerts] = useState<Certs>({ state: 'loading' })

  useEffect(() => {
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/certificates`, { signal: ac.signal })
      .then(async res => {
        const body = res.ok ? await res.json().catch(() => null) : null
        setCerts(Array.isArray(body?.certificates) ? { state: 'ready', certificates: body.certificates, apiServerError: body.apiServerError } : { state: 'error' })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setCerts({ state: 'error' }) })
    return () => ac.abort()
  }, [clusterId])

  const nodeList = useMemo(() => nodeCells(nodes ?? []), [nodes])
  const conditions = useMemo(() => conditionCells(nodes ?? []), [nodes])
  const podGroup = useMemo(() => podCells(pods ?? []), [pods])
  const certList = useMemo(() => (certs.state === 'ready' ? certCells(certs.certificates, Date.now(), certs.apiServerError) : []), [certs])
  const nodeByName = useMemo(() => new Map((nodes ?? []).map(n => [n.name, n])), [nodes])
  const podByKey = useMemo(() => new Map((pods ?? []).map(p => [`${p.namespace ?? ''}/${p.name}`, p])), [pods])

  const nameOf = (c: Cell) => {
    if (c.id === 'apiserver' || c.id === 'ca' || c.id === 'client') return t(`cert.${c.id}`)
    return c.detail && c.id.endsWith(`:${c.detail}`) ? `${c.label} · ${c.detail}` : c.label
  }
  const stateOf = (c: Cell): string => {
    if (c.daysLeft !== undefined) {
      const date = new Date(Date.now() + c.daysLeft * 86_400_000).toLocaleDateString(locale)
      return c.daysLeft < 0 ? t('certExpired', { days: -c.daysLeft }) : t('certExpires', { days: c.daysLeft, date })
    }
    if (c.counts) return t('nsCounts', c.counts)
    if (c.reason && ISSUE_REASONS.has(c.reason)) return tIssue(c.reason, { detail: c.detail ?? '' })
    if (c.reason === 'notReady') return t('notReady')
    if (c.reason === 'notRead') return t('notRead')
    if (c.tone === 'warn') return t('active')
    if (c.tone === 'unknown') return t('unknown')
    return t('healthy')
  }
  const labelOf = (c: Cell) => `${nameOf(c)}, ${stateOf(c)}`
  const tooltipOf = (c: Cell) => (
    <Box>
      <Box sx={{ fontWeight: 700 }}>{nameOf(c)}</Box>
      {c.target?.namespace && <Box sx={{ opacity: 0.8 }}>{c.target.namespace}</Box>}
      <Box>{stateOf(c)}</Box>
    </Box>
  )
  const open = (c: Cell) => {
    if (c.target?.kind === 'namespace') { onOpenNamespace(c.target.name); return }
    if (!c.target) return
    const item = c.target.kind === 'pod' ? podByKey.get(`${c.target.namespace ?? ''}/${c.target.name}`) : nodeByName.get(c.target.name)
    if (item) onOpen(c.target.kind, item)
  }

  const certEmpty = t('notRead')
  const nodesEmpty = nodes ? t('none') : t('notRead')
  const podsEmpty = pods ? t('none') : t('notRead')
  return (
    <Box role="region" aria-label={t('title')}>
      <Typography sx={{ fontSize: '0.8125rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4, opacity: 0.8, mb: 1 }}>{t('title')}</Typography>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(5, minmax(0, 1fr))' }, gap: 2 }}>
        <Group title={t('nodes')} loading={loading} cells={nodeList} empty={nodesEmpty} labelOf={labelOf} tooltipOf={tooltipOf} onOpen={open} />
        <Group title={t('conditions')} loading={loading} cells={conditions} empty={nodesEmpty} labelOf={labelOf} tooltipOf={tooltipOf} onOpen={open} />
        <Group title={podGroup.grouped ? t('podsByNamespace') : t('pods')} loading={loading} cells={podGroup.cells} empty={podsEmpty} note={podsTruncated ? tCharts('incomplete') : undefined} labelOf={labelOf} tooltipOf={tooltipOf} onOpen={open} wide />
        <Group title={t('certificates')} loading={certs.state === 'loading'} cells={certList} empty={certEmpty} labelOf={labelOf} tooltipOf={tooltipOf} />
      </Box>
    </Box>
  )
}
