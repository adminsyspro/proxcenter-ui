'use client'
import { useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Button, Chip, IconButton, InputAdornment, Table, TableBody, TableCell, TableHead,
  TablePagination, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { usePaginationLabels } from '../usePaginationLabels'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import { HELM_ICON, PAGE_SIZES, chartLabel, filterReleases, readErrorKey, releaseKey, statusColor, type ReleaseRow } from './helmUi'
import { HelmReleaseDrawer } from './HelmReleaseDrawer'
import { CatalogDialog } from './CatalogDialog'
import { ChartSheet } from './ChartSheet'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'

const NO_NAMESPACES: string[] = []

/** The cluster's Helm releases, read from their release secrets. */
export function HelmView({
  clusterId, namespace, refreshTick = 0, canManage, writeNamespaces = NO_NAMESPACES, canBrowseCatalog = true, onOpenInfra,
}: {
  clusterId: string
  namespace: string
  refreshTick?: number
  /** k8s.manage on the whole cluster: every release, with ProxCenter's credential. */
  canManage: boolean
  /**
   * Without it, the namespaces where the user installs and changes releases
   * acting as itself (a project member's write role, the cluster's relay on).
   */
  writeNamespaces?: string[]
  /** The catalog: for whoever reads the whole cluster or writes somewhere. */
  canBrowseCatalog?: boolean
  /** Shows the infrastructure bricks card (Proxmox CSI, MetalLB). */
  onOpenInfra?: () => void
}) {
  const t = useTranslations('kubernetes.helm')
  const pager = usePaginationLabels()
  const [rows, setRows] = useState<ReleaseRow[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0])
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [catalogOpen, setCatalogOpen] = useState(false)
  const canWrite = canManage || writeNamespaces.length > 0
  const canWriteIn = (ns: string) => canManage || writeNamespaces.includes(ns)

  useEffect(() => {
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/helm/releases`, { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (!res.ok) { setError(body?.error ?? 'unreachable'); setRows([]); return }
        setError(null)
        setRows(body?.releases ?? [])
        setTruncated(!!body?.truncated)
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') { setError('unreachable'); setRows([]) } })
    return () => ac.abort()
  }, [clusterId, refreshTick, reload])

  const filtered = useMemo(() => filterReleases(rows ?? [], namespace, search), [rows, namespace, search])
  const visible = filtered.slice(page * pageSize, (page + 1) * pageSize)
  const open = (rows ?? []).find(r => releaseKey(r) === openKey) ?? null

  if (rows === null) {
    return <K8sLoading />
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <i className={HELM_ICON} style={{ fontSize: 20 }} />
        <Typography variant="h6" sx={{ fontSize: '1rem' }}>{t('title')}</Typography>
        <Chip size="small" label={filtered.length} />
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
        {canWrite ? (
          <Button size="small" variant="contained" startIcon={<i className="ri-add-line" />} onClick={() => setCatalogOpen(true)} sx={{ alignSelf: 'stretch' }}>
            {t('catalog.open')}
          </Button>
        ) : canBrowseCatalog && (
          <Button size="small" variant="text" onClick={() => setCatalogOpen(true)} sx={{ alignSelf: 'stretch' }}>{t('catalog.browse')}</Button>
        )}
      </Box>

      {error && <Alert severity="error">{t(`error.${readErrorKey(error)}`)}</Alert>}
      {truncated && <Alert severity="warning">{t('truncated')}</Alert>}
      {!error && rows.length === 0 && <Typography sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>}

      {filtered.length > 0 && (
        <>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: 36 }} />
                <TableCell>{t('col.name')}</TableCell>
                <TableCell>{t('col.namespace')}</TableCell>
                <TableCell>{t('col.chart')}</TableCell>
                <TableCell>{t('col.appVersion')}</TableCell>
                <TableCell align="right">{t('col.revision')}</TableCell>
                <TableCell>{t('col.status')}</TableCell>
                <TableCell>{t('col.updated')}</TableCell>
                <TableCell sx={{ width: 40 }} />
              </TableRow>
            </TableHead>
            <TableBody>
              {visible.map(r => (
                <TableRow key={releaseKey(r)} hover sx={{ cursor: 'pointer' }} onClick={() => setOpenKey(releaseKey(r))}>
                  <TableCell><i className={HELM_ICON} style={{ fontSize: 16, opacity: 0.8 }} /></TableCell>
                  <TableCell sx={{ fontWeight: 600 }}>{r.name}</TableCell>
                  <TableCell>{r.namespace}</TableCell>
                  <TableCell>{r.pending ? <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('pending')}</Typography> : chartLabel(r)}</TableCell>
                  <TableCell>{r.appVersion ?? ''}</TableCell>
                  <TableCell align="right">{r.revision}</TableCell>
                  <TableCell><Chip size="small" variant="outlined" color={statusColor(r.status)} label={t(`status.${r.status}`)} /></TableCell>
                  <TableCell>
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

      <HelmReleaseDrawer
        clusterId={clusterId}
        release={open}
        canManage={!!open && canWriteIn(open.namespace)}
        onClose={() => setOpenKey(null)}
        onChanged={() => setReload(n => n + 1)}
        onOpenInfra={onOpenInfra ? () => { setOpenKey(null); onOpenInfra() } : undefined}
      />
      <CatalogDialog
        clusterId={clusterId}
        open={catalogOpen}
        canManage={canWrite}
        onClose={() => {
          // A failed install leaves a release behind: the list shows it.
          setCatalogOpen(false)
          setReload(n => n + 1)
        }}
        onInstalled={target => {
          setCatalogOpen(false)
          setReload(n => n + 1)
          setOpenKey(releaseKey({ namespace: target.namespace, name: target.release }))
        }}
        renderSheet={(pkg, back, ctx) => (
          <ChartSheet
            clusterId={clusterId}
            source={{ type: 'artifacthub', repo: pkg.repo.name, chart: pkg.name }}
            canManage={ctx.canManage}
            writeNamespaces={canManage ? undefined : writeNamespaces}
            gitops={ctx.gitops}
            onOpenInfra={onOpenInfra ? () => { setCatalogOpen(false); onOpenInfra() } : undefined}
            onBack={back}
            onDone={ctx.done}
            onClose={ctx.close}
            onDeploying={ctx.deploying}
          />
        )}
      />
    </Box>
  )
}
