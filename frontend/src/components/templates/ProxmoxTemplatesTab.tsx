'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Alert, Box, Button, InputAdornment, MenuItem, Select, TextField, Tooltip, Typography, useTheme } from '@mui/material'
import { DataGrid, type GridColDef } from '@mui/x-data-grid'

import EmptyState from '@/components/EmptyState'
import { CloneVmDialog, type CloneVmParams } from '@/components/hardware/CloneVmDialog'
import { usedVmidsOnConnection } from '@/components/hardware/utils'
import GuestOsLogo from '@/components/ui/GuestOsLogo'
import { useRBAC } from '@/contexts/RBACContext'
import { useIsVdcTenant } from '@/hooks/useIsVdcTenant'
import { useTaskTracker } from '@/hooks/useTaskTracker'
import { errorMessage, fetchJsonResult } from '@/lib/api/fetchJsonSafe'
import { cloneGuest } from '@/lib/guests/cloneGuestClient'
import { firmwareLabel, guestOsLabel, type GuestDetails } from '@/lib/inventory/guestDetails'
import { formatBytes } from '@/utils/format'

/** The fields of a GET /api/v1/vms row this tab shows. */
interface TemplateRow extends GuestDetails {
  id: string
  connId: string
  connectionName: string
  scope: 'cluster' | 'standalone'
  type: string
  node: string
  vmid: string
  name: string
  template: boolean
  diskGb: number
  /** Absent when Proxmox gave no config: OS and firmware are then unknown. */
  diskTotal?: number
}

const ALL = 'all'
const NO_POOLS: string[] = []

// A small MUI select is 2 px taller than a small text field without this.
const SMALL_SELECT_SX = { '& .MuiInputBase-input.MuiSelect-select': { minHeight: '1.4375em', lineHeight: '1.4375em' } }

const ELLIPSIS_SX = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }

const osOf = (row: TemplateRow) => guestOsLabel(row.type, row)
const firmwareOf = (row: TemplateRow) => (row.diskTotal === undefined ? '' : firmwareLabel(row.type, row))

/** A host, or a connection to a single host: the Proxmox logo, as in the inventory. */
function ProxmoxLogo() {
  const dark = useTheme().palette.mode === 'dark'

  return <img src={dark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8, flexShrink: 0 }} />
}

/** The VMs and containers Proxmox holds as templates, deployed as clones (roadmap#182). */
export default function ProxmoxTemplatesTab() {
  const t = useTranslations()
  const { trackTask } = useTaskTracker()
  const { hasPermission } = useRBAC()
  const canDeploy = hasPermission('vm.clone')
  // A vDC tenant neither sees nor chooses its hosts.
  const isVdcTenant = useIsVdcTenant()

  const [rows, setRows] = useState<TemplateRow[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [partial, setPartial] = useState(false)
  const [search, setSearch] = useState('')
  const [connection, setConnection] = useState(ALL)
  const [source, setSource] = useState<TemplateRow | null>(null)

  useEffect(() => {
    let cancelled = false

    fetchJsonResult<{ vms?: TemplateRow[]; partial?: boolean }>('/api/v1/vms?templates=1')
      .then(result => {
        if (cancelled) return
        if (!result.ok) {
          setLoadError(result.error || `HTTP ${result.status}`)
          return
        }
        setRows((result.data?.vms ?? []).filter(vm => vm.template))
        setPartial(result.data?.partial === true)
      })
      .catch((e: unknown) => { if (!cancelled) setLoadError(errorMessage(e)) })
      .finally(() => { if (!cancelled) setLoading(false) })

    return () => { cancelled = true }
  }, [])

  const connections = useMemo(
    () => [...new Map(rows.map(row => [row.connId, row.connectionName])).entries()].sort((a, b) => a[1].localeCompare(b[1])),
    [rows],
  )

  const visible = useMemo(() => {
    const query = search.trim().toLowerCase()

    return rows.filter(row =>
      (connection === ALL || row.connId === connection)
      && (!query || [row.name, row.vmid, osOf(row)].some(value => value.toLowerCase().includes(query))))
  }, [rows, search, connection])

  const usedVmids = useMemo(() => usedVmidsOnConnection(rows, source?.connId), [rows, source])

  const handleClone = useCallback(async (params: CloneVmParams) => {
    if (!source) return
    const upid = await cloneGuest(source, params, t)

    if (upid) {
      void trackTask({
        upid,
        connId: source.connId,
        node: source.node,
        description: `${params.name || source.name}: ${t('vmActions.clone')}`,
      })
    }
  }, [source, t, trackTask])

  const columns: GridColDef<TemplateRow>[] = useMemo(() => [
    {
      field: 'name',
      headerName: t('common.name'),
      flex: 1,
      minWidth: 160,
      renderCell: p => (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
          <i
            className={p.row.type === 'lxc' ? 'ri-instance-fill' : 'ri-computer-fill'}
            title={p.row.type === 'lxc' ? 'CT' : 'VM'}
            style={{ fontSize: 16, opacity: 0.6, flexShrink: 0 }}
          />
          <Typography variant="body2" noWrap sx={{ fontWeight: 500 }}>{p.row.name}</Typography>
        </Box>
      ),
    },
    { field: 'vmid', headerName: 'ID', width: 80, valueGetter: (_value, row) => Number(row.vmid), valueFormatter: (value: number) => String(value) },
    {
      field: 'os',
      headerName: t('templates.proxmox.os'),
      width: 190,
      valueGetter: (_value, row) => osOf(row),
      renderCell: p => p.value
        ? <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}><GuestOsLogo guestOs={p.value} />{p.value}</Box>
        : '-',
    },
    { field: 'firmware', headerName: t('inventory.createVm.firmware'), width: 120, valueGetter: (_value, row) => firmwareOf(row), renderCell: p => p.value || '-' },
    { field: 'diskGb', headerName: t('inventory.createVm.disk'), type: 'number', width: 90, valueFormatter: (value: number) => (value > 0 ? formatBytes(value * 1024 ** 3) : '-') },
    ...(isVdcTenant ? [] : [
      {
        field: 'node',
        headerName: t('common.node'),
        width: 130,
        renderCell: (p: { row: TemplateRow }) => (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
            <ProxmoxLogo />
            <Box component="span" sx={ELLIPSIS_SX}>{p.row.node}</Box>
          </Box>
        ),
      },
      {
        field: 'connectionName',
        headerName: t('common.connection'),
        width: 160,
        renderCell: (p: { row: TemplateRow }) => (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
            {p.row.scope === 'cluster'
              ? <i className="ri-server-fill" style={{ fontSize: 14, opacity: 0.8, flexShrink: 0 }} />
              : <ProxmoxLogo />}
            <Box component="span" sx={ELLIPSIS_SX}>{p.row.connectionName}</Box>
          </Box>
        ),
      },
    ]),
    ...(canDeploy ? [{
      field: 'actions',
      headerName: t('common.actions'),
      width: 140,
      sortable: false,
      renderCell: (p: { row: TemplateRow }) => (
        <Button size="small" sx={{ py: 0 }} startIcon={<i className="ri-rocket-2-line" style={{ fontSize: 16 }} />} onClick={() => setSource(p.row)}>
          {t('templates.catalog.deploy')}
        </Button>
      ),
    }] : []),
  ], [t, isVdcTenant, canDeploy])

  const partialIcon = partial && (
    <Tooltip title={t('templates.proxmox.partial')}>
      <Box
        component="i"
        className="ri-alert-line"
        role="img"
        aria-label={t('templates.proxmox.partial')}
        sx={{ fontSize: 18, color: 'warning.main', display: 'inline-flex', alignSelf: 'center' }}
      />
    </Tooltip>
  )

  if (loadError) {
    return <Box sx={{ p: 2 }}><Alert severity="error">{t('templates.proxmox.loadFailed', { error: loadError })}</Alert></Box>
  }

  if (!loading && rows.length === 0) {
    return (
      <Box sx={{ p: 2, display: 'flex', flexDirection: 'column' }}>
        {partialIcon}
        <EmptyState icon="ri-file-copy-line" title={t('templates.proxmox.empty')} description={t('templates.proxmox.emptyDesc')} size="medium" />
      </Box>
    )
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, p: 2, height: '100%' }}>
      <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
        <TextField
          size="small"
          placeholder={t('templates.proxmox.search')}
          value={search}
          onChange={e => setSearch(e.target.value)}
          sx={{ width: 260 }}
          slotProps={{
            htmlInput: { 'aria-label': t('templates.proxmox.search') },
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <i className="ri-search-line" style={{ fontSize: 18, opacity: 0.5 }} />
                </InputAdornment>
              ),
            },
          }}
        />
        {!isVdcTenant && connections.length > 1 && (
          <Select
            size="small"
            value={connection}
            onChange={e => setConnection(e.target.value)}
            slotProps={{ input: { 'aria-label': t('common.connection') } }}
            sx={{ ...SMALL_SELECT_SX, minWidth: 200 }}
          >
            <MenuItem value={ALL}>{t('eventsPage.allConnections')}</MenuItem>
            {connections.map(([id, name]) => <MenuItem key={id} value={id}>{name}</MenuItem>)}
          </Select>
        )}
        {partialIcon}
      </Box>

      <Box sx={{ flex: 1, minHeight: 0 }}>
        <DataGrid
          rows={visible}
          columns={columns}
          loading={loading}
          rowHeight={36}
          columnHeaderHeight={40}
          pageSizeOptions={[25, 50, 100]}
          initialState={{
            pagination: { paginationModel: { pageSize: 25 } },
            sorting: { sortModel: [{ field: 'name', sort: 'asc' }] },
          }}
          disableRowSelectionOnClick
          disableColumnMenu
          sx={{
            border: 'none',
            '& .MuiDataGrid-cell': { display: 'flex', alignItems: 'center' },
            '& .MuiDataGrid-columnHeaders': { borderBottom: '1px solid', borderColor: 'divider', bgcolor: 'action.hover' },
            '& .MuiDataGrid-footerContainer': { borderTop: '1px solid', borderColor: 'divider' },
          }}
          localeText={{ noRowsLabel: t('templates.proxmox.noMatch') }}
        />
      </Box>

      {source && (
        <CloneVmDialog
          open
          onClose={() => setSource(null)}
          onClone={handleClone}
          connId={source.connId}
          currentNode={source.node}
          vmName={source.name}
          vmid={source.vmid}
          vmType={source.type}
          // No estimate from this list: it only holds the templates. The
          // dialog asks the cluster for its next free id.
          nextVmid={0}
          existingVmids={usedVmids}
          pools={NO_POOLS}
        />
      )}
    </Box>
  )
}
