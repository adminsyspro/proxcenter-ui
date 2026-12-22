'use client'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Alert, Box, Button, Checkbox, Chip, FormControlLabel, InputAdornment, LinearProgress, Table, TableBody, TableCell,
  TableContainer, TableHead, TablePagination, TableRow, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { AppClass, AppHealth, AppSource, Application, WorkloadKind } from '@/lib/k8s/applications/model'
import {
  EMPTY_FILTERS, NO_ENV, countableApplications, facetCounts, filterApplications, type AppFilters,
} from '@/lib/k8s/applications/filters'
import type { K8sResourceKind, ResourceListItem } from '@/lib/k8s/types'
import { usePaginationLabels } from '../usePaginationLabels'
import { ApplicationDrawer } from './ApplicationDrawer'
import { APPLICATIONS_ICON, HEALTH_COLOR, HEALTH_ORDER, HealthDot, SOURCE_ORDER, SourceIcon, WorkloadIcon } from './applicationsUi'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'

const PAGE_SIZE = 25
/** The route's cap per list (APPLICATIONS_LIST_CAP, server side). */
const LIST_CAP = 500
const CLASSES: AppClass[] = ['service', 'worker', 'job']
const KINDS: WorkloadKind[] = ['deployment', 'statefulset', 'daemonset', 'cronjob', 'job']
/** Column widths of the table (fixed layout: long names are cut, never pushed off screen). */
const COLUMNS: [string, string][] = [
  ['application', '27%'], ['namespace', '16%'], ['env', '13%'], ['class', '10%'], ['ready', '13%'], ['version', '11%'], ['workloads', '10%'],
]
const ELLIPSIS = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const

/** Environments by name, the one for no environment last. */
function envOrder(a: string, b: string): number {
  if (a === NO_ENV) return 1
  if (b === NO_ENV) return -1
  return a.localeCompare(b)
}

type Loaded = { state: 'loading' } | { state: 'error' } | { state: 'ready'; applications: Application[]; truncated: string[] }
type Facet = 'health' | 'class' | 'source' | 'env'

function Counter({ label, value, color }: { label: string; value: number; color?: string }) {
  return (
    <Box role="group" aria-label={label} sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, px: 1.25, py: 0.5, minWidth: 84 }}>
      <Typography sx={{ fontSize: '1.1rem', fontWeight: 800, lineHeight: 1.2, color }}>{value}</Typography>
      <Typography variant="caption" sx={{ color: 'text.secondary' }} noWrap>{label}</Typography>
    </Box>
  )
}

/** The share of each health, as one bar. */
function HealthBar({ counts, total }: { counts: Partial<Record<AppHealth, number>>; total: number }) {
  return (
    <Box sx={{ display: 'flex', height: 4, borderRadius: 2, overflow: 'hidden', bgcolor: 'action.hover' }}>
      {total > 0 && HEALTH_ORDER.map(h => (counts[h] ? <Box key={h} sx={{ width: `${(counts[h]! / total) * 100}%`, bgcolor: HEALTH_COLOR[h] }} /> : null))}
    </Box>
  )
}

function FacetSection({ title, icon, children }: { title: string; icon: string; children: ReactNode }) {
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.25 }}>
        <Box component="i" className={icon} sx={{ fontSize: 14, opacity: 0.7 }} />
        <Typography sx={{ fontSize: '0.7143rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, opacity: 0.7 }}>{title}</Typography>
      </Box>
      {children}
    </Box>
  )
}

function FacetOption({ label, count, checked, onToggle, lead }: { label: string; count: number; checked: boolean; onToggle: () => void; lead?: ReactNode }) {
  return (
    <FormControlLabel
      sx={{ m: 0, '& .MuiFormControlLabel-label': { flex: 1, minWidth: 0 } }}
      control={<Checkbox size="small" checked={checked} onChange={onToggle} sx={{ p: 0.5 }} />}
      label={(
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
          {lead}
          <Typography variant="body2" noWrap sx={{ flex: 1 }}>{label}</Typography>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>{count}</Typography>
        </Box>
      )}
    />
  )
}

/** The deployable software of the cluster: workloads grouped by application, filtered and listed. */
export function ApplicationsView({ clusterId, namespace, refreshTick = 0, onOpenResource, onOpenView }: {
  clusterId: string
  /** The explorer's namespace ('' = all). */
  namespace: string
  refreshTick?: number
  onOpenResource: (kind: K8sResourceKind, item: ResourceListItem) => void
  onOpenView: (view: 'helm' | 'gitops', namespace: string) => void
}) {
  const t = useTranslations('kubernetes.applications')
  const paginationLabels = usePaginationLabels()
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' })
  const [filters, setFilters] = useState<AppFilters>(EMPTY_FILTERS)
  const [page, setPage] = useState(0)
  const [open, setOpen] = useState<Application | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    // A refresh keeps the list on screen until the new one arrives.
    setLoaded(prev => (prev.state === 'ready' ? prev : { state: 'loading' }))
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/applications`, { signal: ac.signal })
      .then(async res => {
        const body = res.ok ? await res.json().catch(() => null) : null
        if (ac.signal.aborted) return
        setLoaded(Array.isArray(body?.applications) ? { state: 'ready', applications: body.applications, truncated: body.truncated ?? [] } : { state: 'error' })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ state: 'error' }) })
    return () => ac.abort()
  }, [clusterId, refreshTick])

  const all = loaded.state === 'ready' ? loaded.applications : []
  const scoped = useMemo(() => ({ ...filters, namespace }), [filters, namespace])
  const countable = useMemo(() => countableApplications(all, scoped), [all, scoped])
  const shown = useMemo(() => filterApplications(all, scoped), [all, scoped])
  const counts = useMemo(() => facetCounts(all, scoped), [all, scoped])
  const systemCount = useMemo(() => countableApplications(all, { ...scoped, system: true }).filter(a => a.system).length, [all, scoped])
  useEffect(() => { setPage(0) }, [filters, namespace])
  // A refresh may shorten the list: never stay on a page past its end.
  const lastPage = Math.max(0, Math.ceil(shown.length / PAGE_SIZE) - 1)
  const current = Math.min(page, lastPage)
  const anyTicked = filters.health.length + filters.class.length + filters.source.length + filters.env.length > 0 || filters.search !== ''

  const toggle = <K extends Facet>(facet: K, value: AppFilters[K][number]) => setFilters(f => {
    const list = f[facet] as string[]
    return { ...f, [facet]: list.includes(value as string) ? list.filter(v => v !== value) : [...list, value] }
  })
  const checked = (facet: Facet, value: string) => (filters[facet] as string[]).includes(value)
  const envs = [...new Set([...Object.keys(counts.env), ...filters.env])].sort(envOrder)
  const visible = (facet: Facet, value: string, count: number | undefined) => !!count || checked(facet, value)
  const kindLabel = (k: string) => t(`kind.${k}`)
  const rowLabel = (a: Application) => [a.name, t(`health.${a.health}`)].join(', ')
  const nameTitle = (a: Application) => [a.name, t(`source.${a.source}`)].join(' · ')
  const withEnv = shown.some(a => a.envs.length > 0)
  const columns = COLUMNS.filter(([c]) => withEnv || c !== 'env')
  const workloadsText = (a: Application) => KINDS.filter(k => a.workloadCounts[k]).map(k => t(`workloads.${k}`, { count: a.workloadCounts[k]! })).join(' · ')

  return (
    // The header and the filters stay put; only the list scrolls.
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, minHeight: 0, flex: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 2, flexWrap: 'wrap' }}>
        <Box sx={{ flex: 1, minWidth: 240 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Box component="i" className={APPLICATIONS_ICON} sx={{ fontSize: 20 }} />
            <Typography variant="h6">{t('title')}</Typography>
          </Box>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('subtitle')}</Typography>
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          <Counter label={t('total')} value={countable.length} />
          {HEALTH_ORDER.map(h => <Counter key={h} label={t(`health.${h}`)} value={counts.health[h] ?? 0} color={HEALTH_COLOR[h]} />)}
        </Box>
      </Box>
      <HealthBar counts={counts.health} total={countable.length} />

      {loaded.state === 'loading' && <K8sLoading />}
      {loaded.state === 'error' && <Alert severity="error">{t('error')}</Alert>}
      {loaded.state === 'ready' && loaded.truncated.length > 0 && (
        <Alert severity="warning">{t('truncated', { kinds: loaded.truncated.map(kindLabel).join(', '), cap: LIST_CAP })}</Alert>
      )}

      {loaded.state === 'ready' && (
        <Box sx={{ display: 'flex', gap: 2, alignItems: 'stretch', minWidth: 0, minHeight: 0, flex: 1 }}>
          {/* The filters run down to the bottom, like the explorer's menu, and scroll on their own if too tall. */}
          <Box role="region" aria-label={t('filters.title')} sx={{ width: 210, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 1.5, border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 1.5, overflowY: 'auto' }}>
            <FacetSection title={t('filters.status')} icon="ri-heart-pulse-line">
              {HEALTH_ORDER.map(h => (
                <FacetOption key={h} label={t(`health.${h}`)} count={counts.health[h] ?? 0} checked={checked('health', h)} onToggle={() => toggle('health', h)} lead={<HealthDot health={h} />} />
              ))}
            </FacetSection>
            <FacetSection title={t('filters.class')} icon="ri-shape-line">
              {CLASSES.map(c => <FacetOption key={c} label={t(`class.${c}`)} count={counts.class[c] ?? 0} checked={checked('class', c)} onToggle={() => toggle('class', c)} />)}
            </FacetSection>
            <FacetSection title={t('filters.source')} icon="ri-git-repository-line">
              {SOURCE_ORDER.filter(s => visible('source', s, counts.source[s])).map((s: AppSource) => (
                <FacetOption key={s} label={t(`source.${s}`)} count={counts.source[s] ?? 0} checked={checked('source', s)} onToggle={() => toggle('source', s)} lead={<SourceIcon source={s} size={14} />} />
              ))}
            </FacetSection>
            <FacetSection title={t('filters.env')} icon="ri-global-line">
              {envs.map(e => <FacetOption key={e} label={e === NO_ENV ? t('noEnv') : e} count={counts.env[e] ?? 0} checked={checked('env', e)} onToggle={() => toggle('env', e)} />)}
            </FacetSection>
            <FacetOption label={t('filters.system')} count={systemCount} checked={filters.system} onToggle={() => setFilters(f => ({ ...f, system: !f.system }))} />
            {anyTicked && (
              <Button size="small" startIcon={<i className="ri-filter-off-line" />} onClick={() => setFilters(f => ({ ...EMPTY_FILTERS, system: f.system }))} sx={{ alignSelf: 'flex-start' }}>
                {t('filters.clear')}
              </Button>
            )}
          </Box>

          <Box role="region" aria-label={t('listLabel')} sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1, overflowY: 'auto' }}>
            <TextField
              size="small"
              placeholder={t('search')}
              value={filters.search}
              onChange={e => setFilters(f => ({ ...f, search: e.target.value }))}
              slotProps={{ htmlInput: { 'aria-label': t('search') }, input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" /></InputAdornment> } }}
              sx={{ maxWidth: 420 }}
            />
            <TableContainer sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
              <Table size="small" sx={{ tableLayout: 'fixed', '& td, & th': { px: 1 } }}>
                <TableHead>
                  <TableRow>
                    {columns.map(([c, width]) => <TableCell key={c} sx={{ width, ...ELLIPSIS }}>{t(`col.${c}`)}</TableCell>)}
                    <TableCell sx={{ width: 28 }} />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {shown.length === 0 && (
                    <TableRow><TableCell colSpan={columns.length + 1}><Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('empty')}</Typography></TableCell></TableRow>
                  )}
                  {shown.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(a => (
                    <TableRow
                      key={a.name}
                      hover
                      role="button"
                      tabIndex={0}
                      aria-label={rowLabel(a)}
                      onClick={() => setOpen(a)}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(a) } }}
                      sx={{ cursor: 'pointer', '& td': { borderLeft: 0 }, '& td:first-of-type': { boxShadow: `inset 3px 0 0 ${HEALTH_COLOR[a.health]}` } }}
                    >
                      <TableCell>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }} title={nameTitle(a)}>
                          <SourceIcon source={a.source} />
                          <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>{a.name}</Typography>
                        </Box>
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2" noWrap>{a.instances.length > 1 ? t('instances', { count: a.instances.length }) : a.instances[0]?.namespace}</Typography>
                      </TableCell>
                      {withEnv && (
                        <TableCell>
                          <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', minWidth: 0 }}>
                            {a.envs.length ? a.envs.map(e => <Chip key={e} size="small" variant="outlined" label={e} sx={{ height: 20, fontSize: '0.6875rem' }} />) : '-'}
                          </Box>
                        </TableCell>
                      )}
                      <TableCell><Typography variant="body2" noWrap>{t(`class.${a.class}`)}</Typography></TableCell>
                      <TableCell>
                        {a.desired > 0 ? (
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <LinearProgress
                              variant="determinate"
                              value={(a.ready / a.desired) * 100}
                              sx={{ flex: 1, height: 4, borderRadius: 2, '& .MuiLinearProgress-bar': { bgcolor: HEALTH_COLOR[a.health] } }}
                            />
                            <Typography variant="body2" sx={{ fontWeight: 600 }}>{a.ready}/{a.desired}</Typography>
                          </Box>
                        ) : <Typography variant="body2" sx={{ color: 'text.secondary' }}>-</Typography>}
                      </TableCell>
                      <TableCell><Typography variant="body2" noWrap title={a.versions.join(', ')}>{a.versions.length > 1 ? t('versions', { count: a.versions.length }) : (a.versions[0] ?? '-')}</Typography></TableCell>
                      <TableCell>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }} title={workloadsText(a)} aria-label={workloadsText(a)}>
                          {KINDS.filter(k => a.workloadCounts[k]).map(k => (
                            <Box key={k} sx={{ display: 'flex', alignItems: 'center', gap: 0.25, color: 'text.secondary' }}>
                              <WorkloadIcon kind={k} size={14} />
                              <Typography variant="body2" sx={{ fontWeight: 600, color: 'text.primary' }}>{a.workloadCounts[k]}</Typography>
                            </Box>
                          ))}
                        </Box>
                      </TableCell>
                      <TableCell padding="none"><Box component="i" className="ri-arrow-right-s-line" sx={{ color: 'text.secondary', fontSize: 18 }} /></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
            {shown.length > PAGE_SIZE && (
              <TablePagination
                component="div"
                count={shown.length}
                page={current}
                onPageChange={(_, p) => setPage(p)}
                rowsPerPage={PAGE_SIZE}
                rowsPerPageOptions={[PAGE_SIZE]}
                {...paginationLabels}
              />
            )}
          </Box>
        </Box>
      )}

      <ApplicationDrawer
        app={open}
        onClose={() => setOpen(null)}
        onOpenResource={(kind, item) => { setOpen(null); onOpenResource(kind, item) }}
        onOpenView={(view, ns) => { setOpen(null); onOpenView(view, ns) }}
      />
    </Box>
  )
}
