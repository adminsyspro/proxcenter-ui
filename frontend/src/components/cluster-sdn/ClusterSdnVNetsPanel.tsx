'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'

import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import CircularProgress from '@mui/material/CircularProgress'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogContentText from '@mui/material/DialogContentText'
import DialogTitle from '@mui/material/DialogTitle'
import IconButton from '@mui/material/IconButton'
import Stack from '@mui/material/Stack'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'
import { DataGrid, type GridColDef } from '@mui/x-data-grid'
import { useTranslations } from 'next-intl'

import ClusterSdnSubnetsDialog from './ClusterSdnSubnetsDialog'
import ClusterSdnVnetDialog from './ClusterSdnVnetDialog'
import { effectiveSdnObject, sdnObjectState } from './sdnPending'
import SdnStateChip from './SdnStateChip'
import type { SdnManagedBy, SdnVNet, SdnZone } from './types'

interface Props {
  connId: string
  canManage?: boolean
  /** Called after a write, so the tab refreshes its pending banner. */
  onChanged?: () => void
}

interface Row {
  vnet: string
  raw: SdnVNet
  view: SdnVNet
}

export default function ClusterSdnVNetsPanel({ connId, canManage = false, onChanged }: Props) {
  const t = useTranslations()
  const [vnets, setVNets] = useState<SdnVNet[]>([])
  const [zones, setZones] = useState<SdnZone[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [dialog, setDialog] = useState<{ vnet: SdnVNet | null } | null>(null)
  const [subnetsOf, setSubnetsOf] = useState<Row | null>(null)
  const [toDelete, setToDelete] = useState<SdnVNet | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const fetchVNets = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [vRes, zRes] = await Promise.all([
        fetch(`/api/v1/connections/${connId}/sdn/vnets`, { cache: 'no-store' }),
        canManage ? fetch(`/api/v1/connections/${connId}/sdn/zones`, { cache: 'no-store' }) : Promise.resolve(null),
      ])
      const body = await vRes.json()
      if (!vRes.ok) throw new Error(body?.error || `HTTP ${vRes.status}`)
      setVNets(body.data?.vnets ?? [])
      if (zRes?.ok) setZones((await zRes.json()).data?.zones ?? [])
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [connId, canManage])

  useEffect(() => {
    void fetchVNets()
  }, [fetchVNets])

  const changed = useCallback(() => {
    void fetchVNets()
    onChanged?.()
  }, [fetchVNets, onChanged])

  const rows: Row[] = useMemo(() => vnets.map(v => ({ vnet: v.vnet, raw: v, view: effectiveSdnObject(v) })), [vnets])

  const managedLabel = (m: SdnManagedBy) => t(`sdn.zones.managed.${m.kind}`, { name: m.name })

  const blockReason = (row: Row, op: 'edit' | 'delete'): string | null => {
    if (!canManage) return t('sdn.apply.tooltip.noPermission')
    const m = row.raw.managedBy
    if (m && (m.kind !== 'sharedUplink' || op === 'delete')) return managedLabel(m)
    if (sdnObjectState(row.raw) === 'deleted') return t('sdn.zones.pendingDelete')
    return null
  }

  const columns: GridColDef<Row>[] = [
    {
      field: 'vnet',
      headerName: t('sdn.vnets.columns.id'),
      flex: 1,
      minWidth: 140,
      renderCell: ({ row }) => (
        <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', height: '100%', minWidth: 0 }}>
          <i className="ri-share-line" style={{ fontSize: 16, opacity: 0.7 }} />
          <Typography variant="body2" noWrap>{row.vnet}</Typography>
          {row.raw.managedBy && (
            <Tooltip title={managedLabel(row.raw.managedBy)}>
              <i className="ri-lock-line" style={{ fontSize: 14, opacity: 0.6 }} aria-label={managedLabel(row.raw.managedBy)} />
            </Tooltip>
          )}
        </Stack>
      ),
    },
    { field: 'alias', headerName: t('sdn.vnets.columns.alias'), flex: 1, minWidth: 140, valueGetter: (_v, row) => row.view.alias || '—' },
    { field: 'zone', headerName: t('sdn.vnets.columns.zone'), width: 140, valueGetter: (_v, row) => row.view.zone || '—' },
    { field: 'tag', headerName: t('sdn.vnets.columns.tag'), width: 100, valueGetter: (_v, row) => row.view.tag ?? '—' },
    { field: 'vlanaware', headerName: t('sdn.vnets.columns.vlanAware'), width: 130, valueGetter: (_v, row) => (Number(row.view.vlanaware ?? 0) ? '✓' : '—') },
    {
      field: 'state',
      headerName: t('sdn.vnets.columns.state'),
      width: 110,
      sortable: false,
      renderCell: ({ row }) => <SdnStateChip state={sdnObjectState(row.raw)} />,
    },
    {
      field: 'actions',
      headerName: '',
      width: 130,
      sortable: false,
      align: 'right',
      renderCell: ({ row }) => {
        const editReason = blockReason(row, 'edit')
        const deleteReason = blockReason(row, 'delete')
        return (
          <Stack direction="row" sx={{ justifyContent: 'flex-end', alignItems: 'center', height: '100%' }}>
            <Tooltip title={t('sdn.subnets.button')}>
              <IconButton size="small" onClick={() => setSubnetsOf(row)} aria-label={t('sdn.subnets.button')} disabled={!canManage}>
                <i className="ri-node-tree" style={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
            <Tooltip title={editReason ?? t('common.edit')}>
              <span>
                <IconButton size="small" disabled={!!editReason} onClick={() => setDialog({ vnet: row.raw })} aria-label={t('common.edit')}>
                  <i className="ri-pencil-line" style={{ fontSize: 16 }} />
                </IconButton>
              </span>
            </Tooltip>
            <Tooltip title={deleteReason ?? t('common.delete')}>
              <span>
                <IconButton size="small" disabled={!!deleteReason} onClick={() => { setDeleteError(null); setToDelete(row.raw) }} aria-label={t('common.delete')}>
                  <i className="ri-delete-bin-line" style={{ fontSize: 16 }} />
                </IconButton>
              </span>
            </Tooltip>
          </Stack>
        )
      },
    },
  ]

  const confirmDelete = async () => {
    if (!toDelete) return
    setDeleting(true)
    setDeleteError(null)
    try {
      const res = await fetch(`/api/v1/connections/${connId}/sdn/vnets/${encodeURIComponent(toDelete.vnet)}`, { method: 'DELETE' })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`)
      setToDelete(null)
      changed()
    } catch (e: any) {
      setDeleteError(e?.message || String(e))
    } finally {
      setDeleting(false)
    }
  }

  const subnetsEditable = subnetsOf ? blockReason(subnetsOf, 'edit') === null : false

  return (
    <Box sx={{ p: 2, display: 'flex', flexDirection: 'column', height: '100%' }}>
      <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center', mb: 2 }}>
        <Typography variant="h6">{t('sdn.vnets.title')}</Typography>
        <Stack direction="row" spacing={1}>
          {canManage && (
            <Button variant="contained" size="small" onClick={() => setDialog({ vnet: null })} startIcon={<i className="ri-add-line" />}>
              {t('sdn.vnets.add')}
            </Button>
          )}
          <Button
            variant="outlined"
            size="small"
            onClick={fetchVNets}
            disabled={loading}
            startIcon={loading ? <CircularProgress size={14} /> : <i className="ri-refresh-line" />}
          >
            {t('sdn.common.reload')}
          </Button>
        </Stack>
      </Stack>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>{t('sdn.common.loadFailed', { error })}</Alert>
      )}

      <Box sx={{ flex: 1, minHeight: 300 }}>
        <DataGrid
          rows={rows}
          columns={columns}
          getRowId={(row) => row.vnet}
          loading={loading}
          disableRowSelectionOnClick
          pageSizeOptions={[10, 25, 50]}
          initialState={{ pagination: { paginationModel: { pageSize: 10 } } }}
          slots={{
            noRowsOverlay: () => (
              <Stack sx={{ alignItems: 'center', justifyContent: 'center', height: '100%' }}>
                <Typography sx={{ color: 'text.secondary' }}>{t('sdn.vnets.empty')}</Typography>
              </Stack>
            ),
          }}
        />
      </Box>

      <ClusterSdnVnetDialog
        connId={connId}
        open={dialog !== null}
        vnet={dialog?.vnet ?? null}
        zones={zones}
        onClose={() => setDialog(null)}
        onSaved={() => {
          setDialog(null)
          changed()
        }}
      />

      <ClusterSdnSubnetsDialog
        connId={connId}
        vnet={subnetsOf?.vnet ?? null}
        canEdit={subnetsEditable}
        onClose={() => setSubnetsOf(null)}
        onChanged={() => onChanged?.()}
      />

      <Dialog open={toDelete !== null} onClose={() => !deleting && setToDelete(null)}>
        <DialogTitle>{t('sdn.vnets.deleteTitle')}</DialogTitle>
        <DialogContent>
          <DialogContentText>{t('sdn.vnets.deleteConfirm', { vnet: toDelete?.vnet ?? '' })}</DialogContentText>
          {deleteError && <Alert severity="error" sx={{ mt: 2 }}>{deleteError}</Alert>}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setToDelete(null)} disabled={deleting}>{t('common.cancel')}</Button>
          <Button color="error" variant="contained" onClick={() => void confirmDelete()} disabled={deleting}>
            {t('common.delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
