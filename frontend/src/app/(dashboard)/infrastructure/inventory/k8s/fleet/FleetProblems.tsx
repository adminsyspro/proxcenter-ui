'use client'
import { useMemo, useState } from 'react'
import {
  Alert, Box, MenuItem, Select, Skeleton, Table, TableBody, TableCell, TableContainer, TableHead, TablePagination, TableRow,
  ToggleButton, ToggleButtonGroup, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import type { FleetClusterSummary, FleetProblem } from '@/lib/k8s/fleet'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import { KindIcon } from '../[id]/KindIcon'
import { usePaginationLabels } from '../[id]/usePaginationLabels'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'

const PAGE_SIZE = 25
const SEVERITY_COLOR = { critical: 'error.main', warning: 'warning.main' } as const

/** The icon of a problem's object; the cluster itself and its certificates have their own. */
export function ProblemIcon({ kind }: { kind: string }) {
  if (kind === 'cluster') return <img src="/images/kubernetes-logo.svg" alt="" width={15} height={15} />
  if (kind === 'cert') return <Box component="i" className="ri-shield-keyhole-line" sx={{ fontSize: 15 }} />
  const kd = kindByApiKind(kind)
  return <KindIcon icon={kd?.icon ?? 'ri-circle-line'} iconImg={kd?.iconImg} size={15} />
}

/** How a problem reads: its main reason, and its object's name (a certificate by its role). */
export function useProblemText() {
  const t = useTranslations('kubernetes.fleet')
  const tReason = useTranslations('kubernetes.issues.reason')
  const mainReason = (p: FleetProblem): string => {
    if (p.reason === 'clusterUnreachable') return t('clusterUnreachable')
    if (p.reason === 'certExpiring') {
      const days = Number(p.detail)
      return days < 0 ? t('certExpired') : t('certExpires', { count: days })
    }
    return tReason.has(p.reason) ? tReason(p.reason, { detail: p.detail ?? '' }) : p.reason
  }
  const objectName = (p: FleetProblem) => (p.kind === 'cert' && t.has(`certName.${p.name}`) ? t(`certName.${p.name}`) : p.name)
  return { mainReason, objectName }
}

/**
 * Every problem of every cluster of the tenant, as the orchestrator's sweep
 * found them: gravest first, filterable by severity and cluster, a page at a
 * time; a row opens the object in its cluster.
 */
export function FleetProblems({ problems, summary, error, onOpen }: {
  problems: FleetProblem[] | null
  summary: FleetClusterSummary[] | null
  error: boolean
  onOpen: (p: FleetProblem) => void
}) {
  const t = useTranslations('kubernetes.fleet')
  const { mainReason, objectName } = useProblemText()
  const locale = useLocale()
  const pager = usePaginationLabels()
  const [severity, setSeverity] = useState<'all' | 'critical' | 'warning'>('all')
  const [cluster, setCluster] = useState('')
  const [page, setPage] = useState(0)

  const shown = useMemo(() => (problems ?? []).filter(p =>
    (severity === 'all' || p.severity === severity) && (!cluster || p.clusterId === cluster)), [problems, severity, cluster])
  const current = Math.min(page, Math.max(0, Math.ceil(shown.length / PAGE_SIZE) - 1))
  // The clusters to filter on: every cluster swept, and any a problem names.
  const clusters = useMemo(() => {
    const m = new Map<string, string>()
    for (const s of summary ?? []) m.set(s.clusterId, s.clusterName ?? s.clusterId)
    for (const p of problems ?? []) if (!m.has(p.clusterId)) m.set(p.clusterId, p.clusterName ?? p.clusterId)
    return [...m.entries()]
  }, [summary, problems])
  const lastSweep = (summary ?? []).map(s => s.sweptAt).filter((s): s is string => !!s).sort((a, b) => a.localeCompare(b)).at(-1)
  let caption = ''
  if (lastSweep) caption = t('sweptAt', { time: new Date(lastSweep).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) })
  else if (summary) caption = t('notSwept')

  const list = () => {
    if (problems === null) return <Box aria-busy="true">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} variant="rounded" height={36} sx={{ mb: 0.75 }} />)}</Box>
    if (shown.length === 0) return <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>
    return (
      <TableContainer sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>{t('object')}</TableCell>
                  <TableCell>{t('cluster')}</TableCell>
                  <TableCell>{t('namespace')}</TableCell>
                  <TableCell>{t('reason')}</TableCell>
                  <TableCell>{t('duration')}</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {shown.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(p => {
                  const others = p.reasons.filter(r => r !== p.reason)
                  return (
                    <TableRow
                      key={`${p.clusterId}/${p.key}`}
                      hover role="button" tabIndex={0}
                      aria-label={`${objectName(p)}, ${p.clusterName ?? p.clusterId}, ${mainReason(p)}`}
                      onClick={() => onOpen(p)}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(p) } }}
                      sx={{ cursor: 'pointer' }}
                    >
                      <TableCell>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                          <Box sx={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, bgcolor: SEVERITY_COLOR[p.severity] }} aria-label={t(p.severity)} />
                          <Box sx={{ display: 'flex', flexShrink: 0, color: 'text.secondary' }}><ProblemIcon kind={p.kind} /></Box>
                          <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>{objectName(p)}</Typography>
                        </Box>
                      </TableCell>
                      <TableCell><Typography variant="body2" noWrap>{p.clusterName ?? p.clusterId}</Typography></TableCell>
                      <TableCell><Typography variant="body2" sx={{ color: 'text.secondary' }} noWrap>{p.namespace ?? ''}</Typography></TableCell>
                      <TableCell>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                          <Typography variant="body2">{mainReason(p)}</Typography>
                          {others.map(r => <Typography key={r} variant="caption" sx={{ color: 'text.secondary' }}>{t.has(`reasonShort.${r}`) ? t(`reasonShort.${r}`) : r}</Typography>)}
                          {p.pods > 1 && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('pods', { count: p.pods })}</Typography>}
                        </Box>
                      </TableCell>
                      <TableCell><Typography variant="caption" sx={{ color: 'text.secondary' }} noWrap>{relativeAge(p.firstSeen)}</Typography></TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            {shown.length > PAGE_SIZE && (
              <TablePagination component="div" count={shown.length} page={current} onPageChange={(_, n) => setPage(n)} rowsPerPage={PAGE_SIZE} rowsPerPageOptions={[PAGE_SIZE]} {...pager} />
            )}
          </TableContainer>
    )
  }

  if (error) return <Alert severity="error">{t('unavailable')}</Alert>

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <ToggleButtonGroup size="small" exclusive value={severity} onChange={(_, v) => { if (v) { setSeverity(v); setPage(0) } }} aria-label={t('severity')}>
          {(['all', 'critical', 'warning'] as const).map(s => <ToggleButton key={s} value={s} sx={{ textTransform: 'none', px: 1.5 }}>{t(s)}</ToggleButton>)}
        </ToggleButtonGroup>
        <Select
          size="small" value={cluster} displayEmpty onChange={e => { setCluster(e.target.value); setPage(0) }}
          inputProps={{ 'aria-label': t('cluster') }} sx={{ ...SMALL_SELECT_SX, minWidth: 180 }}
          renderValue={v => (v ? clusters.find(([id]) => id === v)?.[1] ?? v : t('allClusters'))}
        >
          <MenuItem value="">{t('allClusters')}</MenuItem>
          {clusters.map(([id, name]) => <MenuItem key={id} value={id}>{name}</MenuItem>)}
        </Select>
        <Typography variant="caption" sx={{ color: 'text.secondary', ml: 'auto' }}>
          {caption}
        </Typography>
      </Box>

      {(summary ?? []).filter(s => !s.ok && s.sweptAt).map(s => (
        <Alert key={`f-${s.clusterId}`} severity="warning" sx={{ py: 0.25 }}>{t('sweepFailed', { cluster: s.clusterName ?? s.clusterId, error: s.error ?? '' })}</Alert>
      ))}
      {(summary ?? []).filter(s => s.ok && s.truncated.length > 0).map(s => (
        <Alert key={`t-${s.clusterId}`} severity="info" sx={{ py: 0.25 }}>{t('incomplete', { cluster: s.clusterName ?? s.clusterId, kinds: s.truncated.join(', ') })}</Alert>
      ))}

      {list()}
    </Box>
  )
}
