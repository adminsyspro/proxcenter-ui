'use client'
import { useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Chip, IconButton, InputAdornment, Table, TableBody, TableCell, TableHead,
  TablePagination, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { usePaginationLabels } from '../usePaginationLabels'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { totals } from '@/lib/k8s/vulnerabilities/model'
import { KindIcon } from '../KindIcon'
import { COUNT_KEYS, PAGE_SIZES, VULN_ICON, filterRows, readErrorKey, rowKey, severityColor, type VulnRow } from './vulnUi'
import { VulnReportDrawer } from './VulnReportDrawer'
import K8sSpinner from '@/components/k8s/K8sSpinner'

/** A count of one severity: a coloured chip when there are findings, a muted zero otherwise. */
export function CountCell({ value, severity }: { value: number | undefined; severity: (typeof COUNT_KEYS)[number] }) {
  if (value === undefined) return null
  if (value === 0) return <Typography variant="body2" color="text.disabled" sx={{ width: 52, textAlign: 'center' }}>0</Typography>
  return <Chip size="small" variant="outlined" color={severityColor(severity)} label={value} sx={{ width: 52, '& .MuiChip-label': { px: 0.5 } }} />
}

/** The four counts side by side, critical to low, each named on hover. */
function SeverityCounts({ row, label }: { row: VulnRow; label: (k: (typeof COUNT_KEYS)[number]) => string }) {
  return (
    <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center' }}>
      {COUNT_KEYS.map(k => (
        <Tooltip key={k} title={label(k)}><Box component="span"><CountCell value={row[k]} severity={k} /></Box></Tooltip>
      ))}
    </Box>
  )
}

/** Trivy Operator's vulnerability reports, one per workload container, worst first. */
export function VulnerabilitiesView({
  clusterId, namespace, refreshTick = 0,
}: {
  clusterId: string
  namespace: string
  refreshTick?: number
}) {
  const t = useTranslations('kubernetes.vulnerabilities')
  const pager = usePaginationLabels()
  const [rows, setRows] = useState<VulnRow[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0])
  const [openKey, setOpenKey] = useState<string | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/vulnerabilities`, { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (!res.ok) { setError(body?.error ?? 'unreachable'); setRows([]); return }
        setError(null)
        setRows(body?.rows ?? [])
        setTruncated(!!body?.truncated)
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') { setError('unreachable'); setRows([]) } })
    return () => ac.abort()
  }, [clusterId, refreshTick])

  const filtered = useMemo(() => filterRows(rows ?? [], namespace, search), [rows, namespace, search])
  const sum = useMemo(() => totals(filtered), [filtered])
  const pending = filtered.filter(r => r.pending).length
  const visible = filtered.slice(page * pageSize, (page + 1) * pageSize)
  const open = (rows ?? []).find(r => rowKey(r) === openKey) ?? null

  if (rows === null) {
    return <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><K8sSpinner size={24} /></Box>
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <i className={VULN_ICON} style={{ fontSize: 20 }} />
        <Typography variant="h6" sx={{ fontSize: '1rem' }}>{t('title')}</Typography>
        <Chip size="small" label={filtered.length} />
        {COUNT_KEYS.map(k => (
          <Chip key={k} size="small" variant="outlined" color={sum[k] ? severityColor(k) : 'default'} label={t(`severity.${k.toUpperCase()}`) + ' ' + sum[k]} />
        ))}
        <Box sx={{ flex: 1 }} />
        <TextField
          size="small"
          value={search}
          onChange={e => { setSearch(e.target.value); setPage(0) }}
          placeholder={t('search')}
          sx={{ width: 260 }}
          slotProps={{
            input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" /></InputAdornment> },
            htmlInput: { 'aria-label': t('search') },
          }}
        />
      </Box>

      {error && <Alert severity="error">{t(`error.${readErrorKey(error)}`)}</Alert>}
      {truncated && <Alert severity="warning">{t('truncated')}</Alert>}
      {pending > 0 && <Alert severity="info">{t('pendingNote', { count: pending })}</Alert>}
      {!error && rows.length === 0 && <Typography color="text.secondary">{t('empty')}</Typography>}

      {filtered.length > 0 && (
        <>
          <Table size="small" sx={{ tableLayout: 'fixed', '& td': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: 36 }} />
                <TableCell>{t('col.workload')}</TableCell>
                <TableCell sx={{ width: '12%' }}>{t('col.namespace')}</TableCell>
                <TableCell sx={{ width: '11%' }}>{t('col.container')}</TableCell>
                <TableCell sx={{ width: '20%' }}>{t('col.image')}</TableCell>
                <TableCell sx={{ width: 236 }}>{t('col.bySeverity')}</TableCell>
                <TableCell sx={{ width: 80 }}>{t('col.scanned')}</TableCell>
                <TableCell sx={{ width: 44 }} />
              </TableRow>
            </TableHead>
            <TableBody>
              {visible.map(r => {
                const def = kindByApiKind(r.workloadKind.toLowerCase())
                return (
                  <TableRow key={rowKey(r)} hover sx={{ cursor: 'pointer' }} onClick={() => setOpenKey(rowKey(r))}>
                    <TableCell><KindIcon icon={def?.icon ?? 'ri-box-3-line'} iconImg={def?.iconImg} size={16} /></TableCell>
                    <TableCell sx={{ fontWeight: 600 }}>
                      <Tooltip title={[r.workloadKind, r.workloadName, r.replicaSet ? '(ReplicaSet ' + r.replicaSet + ')' : ''].join(' ')}><span>{r.workloadName}</span></Tooltip>
                    </TableCell>
                    <TableCell><Tooltip title={r.namespace}><span>{r.namespace}</span></Tooltip></TableCell>
                    <TableCell><Tooltip title={r.container}><span>{r.container}</span></Tooltip></TableCell>
                    <TableCell>
                      {r.pending
                        ? <Typography variant="caption" color="text.secondary">{t('pending')}</Typography>
                        : <Tooltip title={r.image ?? ''}><Typography variant="body2" noWrap>{r.image ?? ''}</Typography></Tooltip>}
                    </TableCell>
                    <TableCell><SeverityCounts row={r} label={k => t(`severity.${k.toUpperCase()}`)} /></TableCell>
                    <TableCell>
                      {r.scannedAt && <Tooltip title={new Date(r.scannedAt).toLocaleString()}><span>{relativeAge(r.scannedAt)}</span></Tooltip>}
                    </TableCell>
                    <TableCell>
                      <IconButton size="small" aria-label={t('open')}><i className="ri-arrow-right-s-line" /></IconButton>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
          <TablePagination
            {...pager}
            component="div"
            count={filtered.length}
            page={page}
            onPageChange={(_, p) => setPage(p)}
            rowsPerPage={pageSize}
            rowsPerPageOptions={PAGE_SIZES}
            onRowsPerPageChange={e => { setPageSize(Number(e.target.value)); setPage(0) }}
          />
        </>
      )}

      <VulnReportDrawer clusterId={clusterId} row={open} onClose={() => setOpenKey(null)} />
    </Box>
  )
}
