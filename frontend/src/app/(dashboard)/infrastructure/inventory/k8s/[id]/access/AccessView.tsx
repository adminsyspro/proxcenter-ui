'use client'
import { useMemo, useState } from 'react'
import {
  Alert, Box, Checkbox, Chip, FormControl, FormControlLabel, IconButton, InputAdornment, InputLabel, MenuItem, Select, Table, TableBody,
  TableCell, TableContainer, TableHead, TablePagination, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { AccessGrant, AccessSubject } from '@/lib/k8s/access/model'
import type { SubjectKind } from '@/lib/k8s/access/subjectKey'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import { usePaginationLabels } from '../usePaginationLabels'
import { SUBJECT_ICON, subjectLabel } from '../drawer/SubjectList'
import { IncompleteAlerts, SubjectPanel } from './SubjectPanel'
import { useAccessSubjects, useSubjectGrants } from './useAccess'

export const ACCESS_ICON = 'ri-user-search-line'
const PAGE_SIZE = 10

type KindFilter = 'all' | SubjectKind

export interface SubjectFilters { search: string; kind: KindFilter; system: boolean }

/** The subjects a filter keeps, in the order the server sorted them. */
export function filterSubjects(subjects: AccessSubject[], f: SubjectFilters): AccessSubject[] {
  const q = f.search.trim().toLowerCase()
  return subjects.filter(s =>
    (f.system || !s.system) &&
    (f.kind === 'all' || s.kind === f.kind) &&
    (!q || subjectLabel(s).toLowerCase().includes(q)))
}

/** A count on one line, the height of the filters beside it. */
function Counter({ label, value, color }: { label: string; value: number; color?: string }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 0.75, border: '1px solid', borderColor: 'divider', borderRadius: 1, px: 1.25, height: 38, boxSizing: 'border-box', pt: '7px', whiteSpace: 'nowrap' }}>
      <Typography variant="body1" sx={{ fontWeight: 700, color }}>{value}</Typography>
      <Typography variant="caption" sx={{ color: 'text.secondary' }}>{label}</Typography>
    </Box>
  )
}

/** The permissions on the cluster: who can do what, from its RBAC roles and bindings. */
export function AccessView({ clusterId, initialSubject, refreshTick, onOpenRole }: {
  clusterId: string
  /** A subject to open at once (from a binding's drawer). */
  initialSubject?: string
  refreshTick?: number
  onOpenRole?: (role: AccessGrant['role']) => void
}) {
  const t = useTranslations('kubernetes.access')
  const paginationLabels = usePaginationLabels()
  const loaded = useAccessSubjects(clusterId, refreshTick)
  const [filters, setFiltersState] = useState<SubjectFilters>({ search: '', kind: 'all', system: false })
  const [page, setPage] = useState(0)
  // A change of filter starts again from the first page.
  const setFilters = (update: (f: SubjectFilters) => SubjectFilters) => { setFiltersState(update); setPage(0) }
  const [openKey, setOpenKey] = useState<string | null>(initialSubject ?? null)
  // A new subject handed by the explorer opens at once (state adjusted while rendering, not in an effect).
  const [givenSubject, setGivenSubject] = useState(initialSubject)
  if (initialSubject !== givenSubject) {
    setGivenSubject(initialSubject)
    if (initialSubject) setOpenKey(initialSubject)
  }
  const grants = useSubjectGrants(clusterId, openKey, refreshTick)

  const all = useMemo(() => (loaded.state === 'ready' ? loaded.subjects : []), [loaded])
  const shown = useMemo(() => filterSubjects(all, filters), [all, filters])
  const systemCount = useMemo(() => all.filter(s => s.system).length, [all])
  const lastPage = Math.max(0, Math.ceil(shown.length / PAGE_SIZE) - 1)
  const current = Math.min(page, lastPage)
  // The subject of an opened key, or a bare one built from the key when the list does not hold it (a deep link).
  const openSubject = useMemo<AccessSubject | null>(() => {
    if (!openKey) return null
    const found = all.find(s => s.key === openKey)
    if (found) return found
    const sa = /^sa:([^/]+)\/(.+)$/.exec(openKey)
    if (sa) return { kind: 'ServiceAccount', name: sa[2], namespace: sa[1], key: openKey, bindings: 0, clusterAdmin: false, sensitive: false, system: false }
    const [prefix, ...rest] = openKey.split(':')
    return { kind: prefix === 'group' ? 'Group' : 'User', name: rest.join(':'), key: openKey, bindings: 0, clusterAdmin: false, sensitive: false, system: false }
  }, [openKey, all])

  const rowLabel = (s: AccessSubject) => [subjectLabel(s), t(`kind.${s.kind}`)].join(', ')

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      {/* One line: the title, the filters, then the counters on the right; it wraps on a narrow screen. */}
      <Box data-testid="access-toolbar" sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexShrink: 0 }}>
          <Box component="i" className={ACCESS_ICON} sx={{ fontSize: 20 }} />
          <Typography variant="h6">{t('title')}</Typography>
          {/* What the view shows and what RBAC alone cannot tell, on demand. */}
          <Tooltip
            title={(
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, maxWidth: 380 }}>
                <Typography variant="body2">{t('subtitle')}</Typography>
                <Typography variant="caption" sx={{ display: 'block' }}>{t('limits')}</Typography>
              </Box>
            )}
          >
            <IconButton size="small" aria-label={t('about')} sx={{ color: 'text.secondary' }}>
              <i className="ri-information-line" style={{ fontSize: 17 }} />
            </IconButton>
          </Tooltip>
        </Box>
        {loaded.state === 'ready' && (
          <>
            <TextField
              size="small"
              placeholder={t('search')}
              value={filters.search}
              onChange={e => setFilters(f => ({ ...f, search: e.target.value }))}
              slotProps={{ htmlInput: { 'aria-label': t('search') }, input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" /></InputAdornment> } }}
              sx={{ flex: '1 1 180px', maxWidth: 260 }}
            />
            <FormControl size="small" sx={{ width: 160, flexShrink: 0 }}>
              <InputLabel id="access-kind">{t('type')}</InputLabel>
              <Select
                labelId="access-kind"
                label={t('type')}
                value={filters.kind}
                onChange={e => setFilters(f => ({ ...f, kind: e.target.value as KindFilter }))}
                sx={SMALL_SELECT_SX}
              >
                <MenuItem value="all">{t('typeAll')}</MenuItem>
                <MenuItem value="User">{t('typeUser')}</MenuItem>
                <MenuItem value="Group">{t('typeGroup')}</MenuItem>
                <MenuItem value="ServiceAccount">{t('typeServiceAccount')}</MenuItem>
              </Select>
            </FormControl>
            <FormControlLabel
              control={<Checkbox size="small" checked={filters.system} onChange={() => setFilters(f => ({ ...f, system: !f.system }))} />}
              label={t('system', { count: systemCount })}
              sx={{ mr: 0, whiteSpace: 'nowrap' }}
            />
          </>
        )}
        <Box sx={{ flex: 1 }} />
        {loaded.state === 'ready' && (
          <Box sx={{ display: 'flex', gap: 1, flexShrink: 0 }}>
            <Counter label={t('total')} value={all.filter(s => !s.system).length} />
            <Counter label={t('clusterAdmin')} value={all.filter(s => s.clusterAdmin && !s.system).length} color="error.main" />
            <Counter label={t('sensitive')} value={all.filter(s => s.sensitive && !s.system).length} color="warning.main" />
          </Box>
        )}
      </Box>

      {loaded.state === 'loading' && <K8sLoading />}
      {loaded.state === 'error' && <Alert severity="error">{t('error')}</Alert>}
      {loaded.state === 'ready' && <IncompleteAlerts incomplete={loaded} />}

      {loaded.state === 'ready' && (
        <Box role="region" aria-label={t('listLabel')} sx={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
          <TableContainer sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
            <Table size="small" sx={{ tableLayout: 'fixed', '& td, & th': { px: 1 } }}>
              <TableHead>
                <TableRow>
                  <TableCell>{t('col.subject')}</TableCell>
                  <TableCell sx={{ width: 180 }}>{t('col.type')}</TableCell>
                  <TableCell sx={{ width: 160 }}>{t('col.bindings')}</TableCell>
                  <TableCell sx={{ width: 220 }}>{t('col.flags')}</TableCell>
                  <TableCell sx={{ width: 28 }} />
                </TableRow>
              </TableHead>
              <TableBody>
                {shown.length === 0 && (
                  <TableRow><TableCell colSpan={5}><Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('empty')}</Typography></TableCell></TableRow>
                )}
                {shown.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(s => (
                  <TableRow
                    key={s.key}
                    hover
                    role="button"
                    tabIndex={0}
                    aria-label={rowLabel(s)}
                    onClick={() => setOpenKey(s.key)}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpenKey(s.key) } }}
                    sx={{ cursor: 'pointer' }}
                  >
                    <TableCell>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                        <Box component="i" className={SUBJECT_ICON[s.kind]} sx={{ color: 'text.secondary', fontSize: 16, flexShrink: 0 }} aria-hidden />
                        <Typography variant="body2" noWrap sx={{ fontWeight: 600 }} title={subjectLabel(s)}>{subjectLabel(s)}</Typography>
                      </Box>
                    </TableCell>
                    <TableCell><Typography variant="body2" noWrap>{t(`kind.${s.kind}`)}</Typography></TableCell>
                    <TableCell><Typography variant="body2" noWrap sx={{ color: s.bindings ? 'text.primary' : 'text.secondary' }}>{t('bindings', { count: s.bindings })}</Typography></TableCell>
                    <TableCell>
                      <Box sx={{ display: 'flex', gap: 0.5 }}>
                        {s.clusterAdmin && <Chip size="small" color="error" variant="outlined" label={t('clusterAdmin')} sx={{ height: 20 }} />}
                        {s.sensitive && <Chip size="small" color="warning" variant="outlined" label={t('sensitive')} sx={{ height: 20 }} />}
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
      )}

      <SubjectPanel
        subject={openSubject}
        grants={grants.state === 'ready' ? grants.grants : []}
        state={grants.state}
        incomplete={grants.state === 'ready' ? grants : undefined}
        onClose={() => setOpenKey(null)}
        onOpenRole={onOpenRole ? role => { setOpenKey(null); onOpenRole(role) } : undefined}
      />
    </Box>
  )
}
