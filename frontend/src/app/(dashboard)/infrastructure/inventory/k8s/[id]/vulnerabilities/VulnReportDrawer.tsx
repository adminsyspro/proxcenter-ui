'use client'
import { useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Chip, CircularProgress, Drawer, FormControlLabel, IconButton, InputAdornment, Link, MenuItem, Select, Switch,
  Table, TableBody, TableCell, TableHead, TablePagination, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { usePaginationLabels } from '../usePaginationLabels'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { SEVERITIES } from '@/lib/k8s/vulnerabilities/model'
import { KindIcon } from '../KindIcon'
import { Line } from '../SummaryLine'
import { COUNT_KEYS, filterFindings, readErrorKey, reportPath, severityColor, type VulnDetail, type VulnRow } from './vulnUi'

const FINDINGS_PAGE = 25

type Loaded = { state: 'loading' } | { state: 'error'; code: string } | { state: 'ready'; detail: VulnDetail }

/** One report: the image, and every finding with its fixed version when there is one. */
export function VulnReportDrawer({ clusterId, row, onClose }: { clusterId: string; row: VulnRow | null; onClose: () => void }) {
  return (
    <Drawer
      anchor="right"
      open={!!row}
      onClose={onClose}
      slotProps={{ paper: { sx: { width: 900, maxWidth: '100vw', p: 2, height: 'calc(100% - var(--taskbar-height, 0px))' } } }}
    >
      {row && <ReportDetail key={`${row.namespace}/${row.name}`} clusterId={clusterId} row={row} onClose={onClose} />}
    </Drawer>
  )
}

function ReportDetail({ clusterId, row, onClose }: { clusterId: string; row: VulnRow; onClose: () => void }) {
  const t = useTranslations('kubernetes.vulnerabilities')
  const pager = usePaginationLabels()
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' })
  const [severity, setSeverity] = useState('')
  const [fixableOnly, setFixableOnly] = useState(false)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)

  useEffect(() => {
    const ac = new AbortController()
    fetch(reportPath(clusterId, row), { signal: ac.signal })
      .then(async res => {
        const json = await res.json().catch(() => null)
        setLoaded(res.ok && json ? { state: 'ready', detail: json } : { state: 'error', code: json?.error ?? 'unreachable' })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ state: 'error', code: 'unreachable' }) })
    return () => ac.abort()
  }, [clusterId, row])

  const detail = loaded.state === 'ready' ? loaded.detail : null
  const shown = detail ?? row
  const findings = useMemo(() => filterFindings(detail?.vulnerabilities ?? [], severity, fixableOnly, search), [detail, severity, fixableOnly, search])
  const visible = findings.slice(page * FINDINGS_PAGE, (page + 1) * FINDINGS_PAGE)
  const def = kindByApiKind(row.workloadKind.toLowerCase())

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <KindIcon icon={def?.icon ?? 'ri-box-3-line'} iconImg={def?.iconImg} size={20} />
        <Typography variant="h6" sx={{ fontSize: '1.05rem', fontWeight: 600 }} noWrap>{row.workloadName}</Typography>
        <Chip size="small" label={row.workloadKind} />
        <Chip size="small" icon={<i className="ri-stack-line" />} label={row.namespace} />
        <Box sx={{ flex: 1 }} />
        {COUNT_KEYS.map(k => (
          <Chip key={k} size="small" variant="outlined" color={shown[k] ? severityColor(k) : 'default'} label={t(`severity.${k.toUpperCase()}`) + ' ' + (shown[k] ?? 0)} />
        ))}
        <IconButton size="small" onClick={onClose} aria-label={t('close')}><i className="ri-close-line" /></IconButton>
      </Box>

      <Box sx={{ display: 'flex', flexDirection: 'column' }}>
        {shown.replicaSet && <Line icon="ri-stack-line" label="ReplicaSet"><Typography variant="body2">{shown.replicaSet}</Typography></Line>}
        <Line icon="ri-instance-line" label={t('col.container')}><Typography variant="body2">{row.container}</Typography></Line>
        {shown.image && <Line icon="ri-archive-stack-line" label={t('col.image')}><Typography variant="body2" noWrap title={shown.image}>{shown.image}</Typography></Line>}
        {detail?.digest && <Line icon="ri-fingerprint-line" label={t('digest')}><Typography variant="body2" noWrap title={detail.digest}>{detail.digest}</Typography></Line>}
        {detail?.os && <Line icon="ri-terminal-box-line" label={t('os')}><Typography variant="body2">{detail.os}</Typography></Line>}
        {detail?.scanner && <Line icon="ri-scan-line" label={t('scanner')}><Typography variant="body2">{detail.scanner}</Typography></Line>}
        {shown.scannedAt && (
          <Line icon="ri-time-line" label={t('col.scanned')}>
            <Tooltip title={new Date(shown.scannedAt).toLocaleString()}><Typography variant="body2" component="span">{relativeAge(shown.scannedAt)}</Typography></Tooltip>
          </Line>
        )}
      </Box>

      {loaded.state === 'loading' && <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><CircularProgress size={22} /></Box>}
      {loaded.state === 'error' && <Alert severity="error">{t(`error.${readErrorKey(loaded.code)}`)}</Alert>}
      {detail && detail.vulnerabilities.length === 0 && <Alert severity="success">{t('clean')}</Alert>}

      {detail && detail.vulnerabilities.length > 0 && (
        <>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <Typography variant="subtitle2">{t('findings', { count: findings.length })}</Typography>
            <Box sx={{ flex: 1 }} />
            <FormControlLabel
              control={<Switch size="small" checked={fixableOnly} onChange={e => { setFixableOnly(e.target.checked); setPage(0) }} />}
              label={<Typography variant="body2">{t('fixableOnly')}</Typography>}
            />
            <Select
              size="small"
              value={severity}
              displayEmpty
              onChange={e => { setSeverity(e.target.value); setPage(0) }}
              renderValue={v => (v ? t(`severity.${v}`) : t('allSeverities'))}
              sx={{ minWidth: 150 }}
              inputProps={{ 'aria-label': t('col.severity') }}
            >
              <MenuItem value="">{t('allSeverities')}</MenuItem>
              {SEVERITIES.map(s => <MenuItem key={s} value={s}>{t(`severity.${s}`)}</MenuItem>)}
            </Select>
            <TextField
              size="small"
              value={search}
              onChange={e => { setSearch(e.target.value); setPage(0) }}
              placeholder={t('searchFinding')}
              sx={{ width: 220 }}
              slotProps={{
                input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" /></InputAdornment> },
                htmlInput: { 'aria-label': t('searchFinding') },
              }}
            />
          </Box>
          <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
            <Table size="small" sx={{ tableLayout: 'fixed', '& td': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }}>
              <TableHead>
                <TableRow>
                  <TableCell sx={{ width: 36 }} />
                  <TableCell sx={{ width: 96 }}>{t('col.severity')}</TableCell>
                  <TableCell sx={{ width: 150 }}>{t('col.id')}</TableCell>
                  <TableCell sx={{ width: 120 }}>{t('col.package')}</TableCell>
                  <TableCell sx={{ width: 120 }}>{t('col.installed')}</TableCell>
                  <TableCell sx={{ width: 120 }}>{t('col.fixed')}</TableCell>
                  <TableCell sx={{ width: 56 }} align="right">{t('col.score')}</TableCell>
                  <TableCell>{t('col.title')}</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {visible.map((v, i) => (
                  <TableRow key={`${v.id}/${v.package}/${v.installed}/${i}`}>
                    <TableCell><i className="ri-bug-line" style={{ fontSize: 16, opacity: 0.8 }} /></TableCell>
                    <TableCell><Chip size="small" variant="outlined" color={severityColor(v.severity)} label={t(`severity.${v.severity}`)} /></TableCell>
                    <TableCell sx={{ fontWeight: 600 }}>
                      {v.link ? <Link href={v.link} target="_blank" rel="noopener noreferrer">{v.id}</Link> : v.id}
                    </TableCell>
                    <TableCell><Tooltip title={v.package}><span>{v.package}</span></Tooltip></TableCell>
                    <TableCell><Tooltip title={v.installed}><span>{v.installed}</span></Tooltip></TableCell>
                    <TableCell>{v.fixed ? <Tooltip title={v.fixed}><span>{v.fixed}</span></Tooltip> : <Typography variant="body2" color="text.disabled" component="span">{t('noFix')}</Typography>}</TableCell>
                    <TableCell align="right">{v.score?.toFixed(1) ?? ''}</TableCell>
                    <TableCell>
                      <Tooltip title={v.title ?? ''}><span>{v.title ?? ''}</span></Tooltip>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
          <TablePagination
            {...pager}
            component="div"
            count={findings.length}
            page={page}
            onPageChange={(_, p) => setPage(p)}
            rowsPerPage={FINDINGS_PAGE}
            rowsPerPageOptions={[FINDINGS_PAGE]}
          />
        </>
      )}
    </Box>
  )
}
