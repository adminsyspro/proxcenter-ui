'use client'
import { useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Chip, IconButton, InputAdornment, MenuItem, Select, Table, TableBody, TableCell, TableHead,
  TablePagination, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { usePaginationLabels } from '../usePaginationLabels'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import { GITOPS_KIND_NAMES } from '@/lib/k8s/gitops/model'
import {
  GITOPS_ICON, PAGE_SIZES, filterRows, healthColor, readErrorKey, rowKey, shortSource, syncColor,
  type GitOpsListBody,
} from './gitopsUi'
import { GitOpsDrawer } from './GitOpsDrawer'
import { ToolLogo } from './ToolLogo'
import K8sSpinner from '@/components/k8s/K8sSpinner'

/** The cluster's Argo CD and Flux objects, read from their custom resources. */
export function GitOpsView({
  clusterId, namespace, refreshTick = 0, canManage,
}: {
  clusterId: string
  namespace: string
  refreshTick?: number
  canManage: boolean
}) {
  const t = useTranslations('kubernetes.gitops')
  const pager = usePaginationLabels()
  const [body, setBody] = useState<GitOpsListBody | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [kind, setKind] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0])
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/gitops`, { signal: ac.signal })
      .then(async res => {
        const json = await res.json().catch(() => null)
        if (!res.ok) { setError(json?.error ?? 'unreachable'); setBody({ argocd: false, flux: false, rows: [], truncated: false, failed: [] }); return }
        setError(null)
        setBody(json)
      })
      .catch(err => {
        if ((err as Error).name !== 'AbortError') { setError('unreachable'); setBody({ argocd: false, flux: false, rows: [], truncated: false, failed: [] }) }
      })
    return () => ac.abort()
  }, [clusterId, refreshTick, reload])

  const rows = useMemo(() => body?.rows ?? [], [body])
  const kinds = useMemo(() => GITOPS_KIND_NAMES.filter(k => rows.some(r => r.kind === k)), [rows])
  const filtered = useMemo(() => filterRows(rows, namespace, kind, search), [rows, namespace, kind, search])
  const visible = filtered.slice(page * pageSize, (page + 1) * pageSize)
  const open = rows.find(r => rowKey(r) === openKey) ?? null

  if (body === null) {
    return <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><K8sSpinner size={24} /></Box>
  }
  const installed = body.argocd || body.flux

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <i className={GITOPS_ICON} style={{ fontSize: 20 }} />
        <Typography variant="h6" sx={{ fontSize: '1rem' }}>{t('title')}</Typography>
        <Chip size="small" label={filtered.length} />
        {body.argocd && <Chip size="small" variant="outlined" icon={<ToolLogo tool="argocd" size={14} />} label="Argo CD" />}
        {body.flux && <Chip size="small" variant="outlined" icon={<ToolLogo tool="flux" size={14} />} label="Flux" />}
        <Box sx={{ flex: 1 }} />
        {kinds.length > 1 && (
          <Select
            size="small"
            value={kind}
            displayEmpty
            onChange={e => { setKind(e.target.value); setPage(0) }}
            renderValue={v => (v ? t(`kind.${v}`) : t('allKinds'))}
            sx={{ minWidth: 190 }}
            inputProps={{ 'aria-label': t('col.kind') }}
          >
            <MenuItem value="">{t('allKinds')}</MenuItem>
            {kinds.map(k => <MenuItem key={k} value={k}>{t(`kind.${k}`)}</MenuItem>)}
          </Select>
        )}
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
      {body.truncated && <Alert severity="warning">{t('truncated')}</Alert>}
      {body.failed.length > 0 && (
        <Alert severity="warning">
          {t('partial', { kinds: body.failed.map(f => t(`kind.${f.kind}`)).join(', ') })}
        </Alert>
      )}
      {!error && !installed && <Alert severity="info" icon={<i className={GITOPS_ICON} />}>{t('notInstalled')}</Alert>}
      {!error && installed && rows.length === 0 && <Typography color="text.secondary">{t('empty')}</Typography>}

      {filtered.length > 0 && (
        <>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: 36 }} />
                <TableCell>{t('col.name')}</TableCell>
                <TableCell>{t('col.kind')}</TableCell>
                <TableCell>{t('col.source')}</TableCell>
                <TableCell>{t('col.revision')}</TableCell>
                <TableCell>{t('col.sync')}</TableCell>
                <TableCell>{t('col.health')}</TableCell>
                <TableCell>{t('col.updated')}</TableCell>
                <TableCell sx={{ width: 40 }} />
              </TableRow>
            </TableHead>
            <TableBody>
              {visible.map(r => (
                <TableRow key={rowKey(r)} hover sx={{ cursor: 'pointer' }} onClick={() => setOpenKey(rowKey(r))}>
                  <TableCell><ToolLogo tool={r.tool} /></TableCell>
                  <TableCell sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
                    <Tooltip title={`${r.namespace}/${r.name}`}><span>{r.name}</span></Tooltip>
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>{t(`kind.${r.kind}`)}</TableCell>
                  <TableCell sx={{ maxWidth: 260 }}>
                    <Tooltip title={[r.source, r.path].filter(Boolean).join(' · ')}>
                      <Typography variant="body2" noWrap>{[shortSource(r.source), r.path].filter(Boolean).join(' · ')}</Typography>
                    </Tooltip>
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>{r.revision ?? ''}</TableCell>
                  <TableCell>
                    {r.sync !== 'none' && <Chip size="small" variant="outlined" color={syncColor(r.sync)} label={t(`sync.${r.sync}`)} />}
                  </TableCell>
                  <TableCell>
                    {r.health !== 'none' && <Chip size="small" variant="outlined" color={healthColor(r.health)} label={t(`health.${r.health}`)} />}
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    {r.updatedAt && (
                      <Tooltip title={new Date(r.updatedAt).toLocaleString()}>
                        <span>{relativeAge(r.updatedAt)}</span>
                      </Tooltip>
                    )}
                  </TableCell>
                  <TableCell>
                    <IconButton size="small" aria-label={t('open')}><i className="ri-arrow-right-s-line" /></IconButton>
                  </TableCell>
                </TableRow>
              ))}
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

      <GitOpsDrawer
        clusterId={clusterId}
        row={open}
        canManage={canManage}
        onClose={() => setOpenKey(null)}
        onChanged={() => setReload(n => n + 1)}
      />
    </Box>
  )
}
