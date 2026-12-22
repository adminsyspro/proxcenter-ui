'use client'

import { useMemo, useState } from 'react'
import { Alert, Box, Card, InputAdornment, MenuItem, TextField, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material'
import { DataGrid, type GridColDef } from '@mui/x-data-grid'
import { useTheme } from '@mui/material/styles'
import { useTranslations } from 'next-intl'

import type { CephLogEntry, CephLogLevel } from '@/lib/ceph/cephLog'
import { useCephLog } from './hooks/useCephLog'
import { PveGlyph, SMALL_SELECT_SX } from './provisionUi'
import { fillColumnLg, softColor } from './ui'

/*
   Logs tab of the Ceph cockpit (ui#1450): the cluster log of a node, as the
   Log panel of Proxmox shows it, newest line first, in a paged grid that fits
   the page as on the Events page. The debug lines (pgmap every second or two)
   stay hidden until asked; a search and a filter on the warnings narrow it.
*/

type LevelFilter = 'warn' | 'all' | 'debug'

const SHOWN: Record<LevelFilter, (level: CephLogLevel | null) => boolean> = {
  warn: l => l === 'WRN' || l === 'ERR',
  all: l => l !== 'DBG',
  debug: () => true,
}

const LEVEL_COLOR: Partial<Record<CephLogLevel, 'error' | 'warning' | 'info'>> = { ERR: 'error', WRN: 'warning', SEC: 'info' }

/** The tint of a line, as on the Events page. */
const ROW_CLASS: Record<string, string> = { ERR: 'row-error', WRN: 'row-warning' }

/** The node's own time, as written in the file: no shift to the browser's zone. */
const shownTime = (time: string | null) => (time ? time.slice(0, 19).replace('T', ' ') : '')

function LevelChip({ level }: { level: CephLogLevel | null }) {
  const theme = useTheme()
  const color = level ? LEVEL_COLOR[level] : undefined
  return (
    <Box
      component='span'
      sx={{ px: 0.75, borderRadius: 0.5, fontWeight: 700, fontSize: 11, fontFamily: 'monospace', color: color ? `${color}.main` : 'text.secondary', bgcolor: color ? softColor(theme, color, 0.12) : 'action.hover' }}
    >
      {level ?? '·'}
    </Box>
  )
}

export default function LogsTab({ conn }: Readonly<{ conn: string }>) {
  const t = useTranslations('cephCockpit.logs')
  const [node, setNode] = useState<string | null>(null)
  const [level, setLevel] = useState<LevelFilter>('all')
  const [search, setSearch] = useState('')
  const { read, node: shownNode, nodes, error, loading } = useCephLog(conn, node)

  const columns = useMemo<GridColDef<CephLogEntry>[]>(() => [
    { field: 'time', headerName: t('columns.time'), width: 170, sortable: false, valueGetter: (_v, row) => shownTime(row.time) },
    { field: 'level', headerName: t('columns.level'), width: 80, sortable: false, renderCell: p => <LevelChip level={p.row.level} /> },
    { field: 'daemon', headerName: t('columns.daemon'), width: 170, sortable: false },
    {
      field: 'message',
      headerName: t('columns.message'),
      flex: 1,
      minWidth: 240,
      sortable: false,
      renderCell: p => (
        <Box component='span' sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.row.message}>
          {p.row.channel === 'audit' && (
            <Box component='span' sx={{ mr: 1, px: 0.5, borderRadius: 0.5, fontSize: 10.5, bgcolor: 'action.selected', color: 'text.secondary' }}>audit</Box>
          )}
          {p.row.message}
        </Box>
      ),
    },
  ], [t])

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return (read?.entries ?? [])
      .filter(e => SHOWN[level](e.level))
      .filter(e => !needle || e.message.toLowerCase().includes(needle) || (e.daemon ?? '').toLowerCase().includes(needle))
      .reverse()
  }, [read, level, search])

  return (
    <Box data-testid='logs-tab' sx={[{ display: 'flex', flexDirection: 'column', minHeight: 0 }, fillColumnLg]}>
      {/* As the Events page: the filters head the card, the grid fills the rest and pages its lines. */}
      <Card variant='outlined' data-testid='logs-card' sx={[{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }, fillColumnLg]}>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5, p: 2, flex: 'none' }}>
          <TextField
            select
            size='small'
            value={shownNode ?? ''}
            disabled={nodes.length === 0}
            onChange={e => setNode(e.target.value)}
            slotProps={{ select: { SelectDisplayProps: { 'aria-label': t('node') } as object } }}
            sx={{ width: 200, ...SMALL_SELECT_SX }}
          >
            {nodes.map(n => (
              <MenuItem key={n} value={n}>
                <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 1 }}><PveGlyph status='online' />{n}</Box>
              </MenuItem>
            ))}
          </TextField>
          <ToggleButtonGroup size='small' exclusive value={level} onChange={(_, v: LevelFilter | null) => v && setLevel(v)}>
            <ToggleButton value='warn'>{t('levels.warn')}</ToggleButton>
            <ToggleButton value='all'>{t('levels.all')}</ToggleButton>
            <ToggleButton value='debug'>{t('levels.debug')}</ToggleButton>
          </ToggleButtonGroup>
          <TextField
            size='small'
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={t('search')}
            slotProps={{
              htmlInput: { 'aria-label': t('search') },
              input: { startAdornment: <InputAdornment position='start'><i className='ri-search-line' aria-hidden /></InputAdornment> },
            }}
            sx={{ width: 260 }}
          />
          {read && (
            <Typography variant='caption' sx={{ color: 'text.secondary', ml: 'auto' }}>
              {t('count', { shown: shown.length, read: read.entries.length, total: read.total })}
            </Typography>
          )}
        </Box>
        {error && !read && <Box sx={{ px: 2, pb: 2 }}><Alert severity='error'>{t('error')}</Alert></Box>}
        <Box data-testid='logs-grid-slot' sx={theme => ({ position: 'relative', flex: '1 1 auto', minHeight: 0, height: 560, [theme.breakpoints.up('lg')]: { height: 'auto' } })}>
          <Box data-testid='logs-grid' sx={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
            <DataGrid
              rows={shown}
              columns={columns}
              getRowId={row => row.n}
              loading={loading && !error}
              density='compact'
              disableVirtualization
              disableColumnMenu
              disableRowSelectionOnClick
              pageSizeOptions={[25, 50, 100]}
              initialState={{ pagination: { paginationModel: { pageSize: 100 } } }}
              localeText={{ noRowsLabel: t('empty') }}
              getRowClassName={p => ROW_CLASS[p.row.level ?? ''] ?? ''}
              sx={theme => ({
                border: 'none',
                fontFamily: 'monospace',
                fontSize: 12,
                '& .MuiDataGrid-columnHeaders': { fontFamily: theme.typography.fontFamily },
                '& .row-error': { bgcolor: softColor(theme, 'error', 0.06) },
                '& .row-warning': { bgcolor: softColor(theme, 'warning', 0.05) },
              })}
            />
          </Box>
        </Box>
      </Card>
    </Box>
  )
}
