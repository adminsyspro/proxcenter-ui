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

import { NodeIcon } from '@/app/(dashboard)/infrastructure/inventory/components/TreeIcons'

import ClusterSdnZoneDialog from './ClusterSdnZoneDialog'
import { effectiveSdnObject, sdnObjectState } from './sdnPending'
import SdnStateChip from './SdnStateChip'
import type { SdnManagedBy, SdnNodeStatus, SdnZone } from './types'

interface Props {
  connId: string
  canManage?: boolean
  /** Per-node SDN state from the status route. */
  nodes?: SdnNodeStatus[]
  ipamBackends?: string[]
  /** Called after a write, so the tab refreshes its pending banner. */
  onChanged?: () => void
}

const EDITABLE = new Set(['simple', 'vlan', 'vxlan'])
const TYPE_LABELS: Record<string, string> = { simple: 'Simple', vlan: 'VLAN', qinq: 'QinQ', vxlan: 'VXLAN', evpn: 'EVPN' }

interface Row {
  zone: string
  raw: SdnZone
  view: SdnZone
}

export default function ClusterSdnZonesPanel({ connId, canManage = false, nodes = [], ipamBackends = [], onChanged }: Props) {
  const t = useTranslations()
  const [zones, setZones] = useState<SdnZone[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [dialog, setDialog] = useState<{ zone: SdnZone | null } | null>(null)
  const [toDelete, setToDelete] = useState<SdnZone | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const fetchZones = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/v1/connections/${connId}/sdn/zones`, { cache: 'no-store' })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`)
      setZones(body.data?.zones ?? [])
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [connId])

  useEffect(() => {
    void fetchZones()
  }, [fetchZones])

  const changed = useCallback(() => {
    void fetchZones()
    onChanged?.()
  }, [fetchZones, onChanged])

  const rows: Row[] = useMemo(
    () => zones.map(z => ({ zone: z.zone, raw: z, view: effectiveSdnObject(z) })),
    [zones],
  )

  // Node state per zone: the nodes that do not run it as Proxmox has it.
  const behindByZone = useMemo(() => {
    const out = new Map<string, Array<{ node: string; status: string }>>()
    const ok = new Map<string, number>()
    for (const n of nodes) {
      for (const z of n.zones) {
        if (z.status === 'available') ok.set(z.zone, (ok.get(z.zone) ?? 0) + 1)
        else out.set(z.zone, [...(out.get(z.zone) ?? []), { node: n.node, status: z.status }])
      }
    }
    return { behind: out, ok }
  }, [nodes])

  const managedLabel = (m: SdnManagedBy) => t(`sdn.zones.managed.${m.kind}`, { name: m.name })

  const editBlockReason = (row: Row): string | null => {
    if (!canManage) return t('sdn.apply.tooltip.noPermission')
    if (row.raw.managedBy) return managedLabel(row.raw.managedBy)
    if (!EDITABLE.has(String(row.view.type))) return t('sdn.zones.notEditableType')
    if (sdnObjectState(row.raw) === 'deleted') return t('sdn.zones.pendingDelete')
    return null
  }

  const columns: GridColDef<Row>[] = [
    {
      field: 'zone',
      headerName: t('sdn.zones.columns.id'),
      flex: 1,
      minWidth: 140,
      renderCell: ({ row }) => (
        <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', height: '100%', minWidth: 0 }}>
          <i className="ri-grid-line" style={{ fontSize: 16, opacity: 0.7 }} />
          <Typography variant="body2" noWrap>{row.zone}</Typography>
          {row.raw.managedBy && (
            <Tooltip title={managedLabel(row.raw.managedBy)}>
              <i className="ri-lock-line" style={{ fontSize: 14, opacity: 0.6 }} aria-label={managedLabel(row.raw.managedBy)} />
            </Tooltip>
          )}
        </Stack>
      ),
    },
    { field: 'type', headerName: t('sdn.zones.columns.type'), width: 100, valueGetter: (_v, row) => TYPE_LABELS[String(row.view.type)] ?? row.view.type },
    {
      field: 'state',
      headerName: t('sdn.zones.columns.state'),
      width: 110,
      sortable: false,
      renderCell: ({ row }) => <SdnStateChip state={sdnObjectState(row.raw)} />,
    },
    { field: 'nodes', headerName: t('sdn.zones.columns.nodes'), flex: 1, minWidth: 140, valueGetter: (_v, row) => row.view.nodes || t('sdn.zones.allNodes') },
    { field: 'mtu', headerName: t('sdn.zones.columns.mtu'), width: 80, valueGetter: (_v, row) => row.view.mtu ?? '—' },
    { field: 'ipam', headerName: t('sdn.zones.columns.ipam'), width: 90, valueGetter: (_v, row) => row.view.ipam ?? '—' },
    {
      field: 'nodeState',
      headerName: t('sdn.zones.columns.nodeState'),
      flex: 1.2,
      minWidth: 180,
      sortable: false,
      renderCell: ({ row }) => {
        const behind = behindByZone.behind.get(row.zone) ?? []
        const ok = behindByZone.ok.get(row.zone) ?? 0
        if (behind.length === 0) {
          return (
            <Typography variant="body2" noWrap sx={{ color: 'text.secondary', lineHeight: '52px' }}>
              {ok > 0 ? t('sdn.zones.nodeStateOk', { count: ok }) : '—'}
            </Typography>
          )
        }
        const text = behind.map(b => `${b.node} (${t(`sdn.zones.nodeStatus.${b.status === 'error' ? 'error' : 'pending'}`)})`).join(', ')
        return (
          <Tooltip title={text}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', height: '100%', minWidth: 0, overflow: 'hidden' }}>
              {behind.map(b => (
                <Stack key={b.node} direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
                  <NodeIcon status="online" size={14} />
                  <Typography variant="body2" noWrap sx={{ color: b.status === 'error' ? 'error.main' : 'warning.main' }}>{b.node}</Typography>
                </Stack>
              ))}
            </Stack>
          </Tooltip>
        )
      },
    },
    {
      field: 'actions',
      headerName: '',
      width: 96,
      sortable: false,
      align: 'right',
      renderCell: ({ row }) => {
        const reason = editBlockReason(row)
        return (
          <Stack direction="row" sx={{ justifyContent: 'flex-end', alignItems: 'center', height: '100%' }}>
            <Tooltip title={reason ?? t('common.edit')}>
              <span>
                <IconButton size="small" disabled={!!reason} onClick={() => setDialog({ zone: row.raw })} aria-label={t('common.edit')}>
                  <i className="ri-pencil-line" style={{ fontSize: 16 }} />
                </IconButton>
              </span>
            </Tooltip>
            <Tooltip title={reason ?? t('common.delete')}>
              <span>
                <IconButton size="small" disabled={!!reason} onClick={() => { setDeleteError(null); setToDelete(row.raw) }} aria-label={t('common.delete')}>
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
      const res = await fetch(`/api/v1/connections/${connId}/sdn/zones/${encodeURIComponent(toDelete.zone)}`, { method: 'DELETE' })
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

  return (
    <Box sx={{ p: 2, display: 'flex', flexDirection: 'column', height: '100%' }}>
      <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center', mb: 2 }}>
        <Typography variant="h6">{t('sdn.zones.title')}</Typography>
        <Stack direction="row" spacing={1}>
          {canManage && (
            <Button variant="contained" size="small" onClick={() => setDialog({ zone: null })} startIcon={<i className="ri-add-line" />}>
              {t('sdn.zones.add')}
            </Button>
          )}
          <Button
            variant="outlined"
            size="small"
            onClick={fetchZones}
            disabled={loading}
            startIcon={loading ? <CircularProgress size={14} /> : <i className="ri-refresh-line" />}
          >
            {t('sdn.common.reload')}
          </Button>
        </Stack>
      </Stack>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {t('sdn.common.loadFailed', { error })}
        </Alert>
      )}

      <Box sx={{ flex: 1, minHeight: 300 }}>
        <DataGrid
          rows={rows}
          columns={columns}
          getRowId={(row) => row.zone}
          loading={loading}
          autoHeight={false}
          disableRowSelectionOnClick
          pageSizeOptions={[10, 25, 50]}
          initialState={{ pagination: { paginationModel: { pageSize: 10 } } }}
          slots={{
            noRowsOverlay: () => (
              <Stack sx={{ alignItems: 'center', justifyContent: 'center', height: '100%' }}>
                <Typography sx={{ color: 'text.secondary' }}>{t('sdn.zones.empty')}</Typography>
              </Stack>
            ),
          }}
        />
      </Box>

      <ClusterSdnZoneDialog
        connId={connId}
        open={dialog !== null}
        zone={dialog?.zone ?? null}
        ipamBackends={ipamBackends}
        onClose={() => setDialog(null)}
        onSaved={() => {
          setDialog(null)
          changed()
        }}
      />

      <Dialog open={toDelete !== null} onClose={() => !deleting && setToDelete(null)}>
        <DialogTitle>{t('sdn.zones.deleteTitle')}</DialogTitle>
        <DialogContent>
          <DialogContentText>{t('sdn.zones.deleteConfirm', { zone: toDelete?.zone ?? '' })}</DialogContentText>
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
