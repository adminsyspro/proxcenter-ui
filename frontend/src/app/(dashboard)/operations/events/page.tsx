'use client'

import { useEffect, useMemo, useState } from 'react'

import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'

import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  FormControl,
  InputAdornment,
  MenuItem,
  Select,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
  alpha,
  useTheme
} from '@mui/material'
import { DataGrid } from '@mui/x-data-grid'
import type { ChipProps } from '@mui/material'
import type { GridColDef, GridRenderCellParams, GridRowParams } from '@mui/x-data-grid'

import { usePageTitle } from '@/contexts/PageTitleContext'
import { useLicense } from '@/contexts/LicenseContext'
import { useIsVdcTenant } from '@/hooks/useIsVdcTenant'
import { useSWRFetch } from '@/hooks/useSWRFetch'
import { useRefreshInterval } from '@/hooks/useRefreshInterval'

import TaskDetailDialog from '@/components/TaskDetailDialog'
import TaskArchive from '@/components/events/TaskArchive'
import EmptyState from '@/components/EmptyState'
import { DonutStatCard, DonutTotalCard } from '@/components/charts/DonutStatCards'

import type { EventsResponse, FeedEvent } from './types'

type Translate = ReturnType<typeof useTranslations>

/* --------------------------------
   Helpers
-------------------------------- */

function timeAgo(date: string, t: Translate) {
  const now = new Date()
  const past = new Date(date)
  const diff = Math.floor((now.getTime() - past.getTime()) / 1000)

  if (diff < 60) return t('eventsPage.aFewSecondsAgo')
  if (diff < 3600) return t('eventsPage.minutesAgo', { count: Math.floor(diff / 60) })
  if (diff < 86400) return t('eventsPage.hoursAgo', { count: Math.floor(diff / 3600) })

return t('eventsPage.daysAgo', { count: Math.floor(diff / 86400) })
}

function formatTaskType(type: string, t: Translate) {
  // PVE task types are open-ended (pve-ha-lrm, vzdump, qmstart, vncproxy, …)
  // — we only translate the common ones in messages.events.taskTypes; for
  // anything else we fall back to the raw type string. next-intl throws
  // MISSING_MESSAGE on unknown keys, so we probe with t.has() first instead
  // of using defaultValue (which next-intl doesn't honour).
  const key = `events.taskTypes.${type}`
  if (typeof t.has === 'function' && !t.has(key)) return type
  try {
    return t(key)
  } catch {
    return type
  }
}

/* --------------------------------
   Components
-------------------------------- */

function LevelChip({ level, t }: Readonly<{ level: string; t: Translate }>) {
  const config: Record<string, { label: string; color: ChipProps['color'] }> = {
    error: { label: t('eventsPage.levelError'), color: 'error' },
    warning: { label: t('eventsPage.levelWarning'), color: 'warning' },
    info: { label: t('eventsPage.levelInfo'), color: 'info' }
  }

  const cfg = config[level] || config.info


return <Chip size='small' label={cfg.label} color={cfg.color} sx={{ minWidth: 70 }} />
}

function StatusChip({ status, t }: Readonly<{ status: string | null; t: Translate }>) {
  if (!status) return null

  if (status === 'running') {
    return <Chip size='small' label={t('eventsPage.statusRunning')} color='primary' variant='outlined' />
  }

  if (status === 'OK') {
    return <Chip size='small' label={t('eventsPage.statusOk')} color='success' variant='outlined' />
  }

  if (status.includes('WARNINGS')) {
    return <Chip size='small' label={t('eventsPage.statusWarnings')} color='warning' variant='outlined' />
  }


return <Chip size='small' label={t('eventsPage.statusFailed')} color='error' variant='outlined' />
}

function CategoryChip({ category, t }: Readonly<{ category: string; t: Translate }>) {
  const config: Record<string, { label: string; icon: string; color: ChipProps['color'] }> = {
    task: { label: t('eventsPage.categoryTask'), icon: 'ri-play-circle-line', color: 'primary' },
    log: { label: t('eventsPage.categoryLog'), icon: 'ri-file-text-line', color: 'default' }
  }

  const cfg = config[category] || config.log


return (
    <Chip
      size='small'
      label={cfg.label}
      color={cfg.color}
      variant='outlined'
      icon={<i className={cfg.icon} style={{ fontSize: 14 }} />}
    />
  )
}

/* --------------------------------
   Page
-------------------------------- */

export default function EventsPage() {
  const t = useTranslations()
  const isVdcTenant = useIsVdcTenant()
  const theme = useTheme()
  const { isEnterprise } = useLicense()

  const { setPageInfo } = usePageTitle()

  // Recent = the cluster feed (latest tasks and logs, polled); Archive = the
  // task history every node keeps (#1225). Kept in the URL so it can be linked.
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const view = searchParams.get('view') === 'archive' ? 'archive' : 'recent'
  const [archiveRefreshedAt, setArchiveRefreshedAt] = useState(0)

  const setView = (next: string | null) => {
    if (!next || next === view) return
    const params = new URLSearchParams(searchParams.toString())

    if (next === 'archive') params.set('view', 'archive')
    else params.delete('view')
    const qs = params.toString()

    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
  }

  // SWR data fetching with configurable polling
  const eventsRefreshInterval = useRefreshInterval(30000)
  const { data: eventsResponse, error, isLoading, mutate } = useSWRFetch<EventsResponse>(view === 'recent' ? '/api/v1/events?limit=500' : null, {
    refreshInterval: eventsRefreshInterval,
    onSuccess: (json: EventsResponse | undefined) => {
      // Envoyer les événements à l'orchestrator pour analyse (alertes sur événements)
      // Seulement en mode Enterprise
      const eventsData = Array.isArray(json?.data) ? json.data : []
      if (isEnterprise && eventsData.length > 0) {
        fetch('/api/v1/orchestrator/alerts/events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(eventsData)
        }).catch(err => {
          // Silencieux si l'orchestrator n'est pas disponible
          console.debug('Event processing skipped:', err.message)
        })
      }
    }
  })

  const events = useMemo(() => {
    return Array.isArray(eventsResponse?.data) ? eventsResponse.data : []
  }, [eventsResponse])
  const loading = isLoading

  useEffect(() => {
    setPageInfo(t('events.title'), t('events.title'), 'ri-calendar-event-line')

return () => setPageInfo('', '', '')
  }, [setPageInfo, t])

  // Filtres
  const [q, setQ] = useState('')
  const [levelFilter, setLevelFilter] = useState('all')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [connectionFilter, setConnectionFilter] = useState('all')

  // Task detail dialog
  const [selectedTask, setSelectedTask] = useState<FeedEvent | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)

  // Liste des connexions uniques
  const connections = useMemo(() => {
    const names = new Set(events.map(e => e.connectionName).filter(Boolean))


return ['all', ...Array.from(names)]
  }, [events])

  // Filtrage
  const filtered = useMemo(() => {
    const qq = q.trim().toLowerCase()


return events.filter(e => {
      const matchQ =
        !qq ||
        e.message?.toLowerCase().includes(qq) ||
        (!isVdcTenant && e.node?.toLowerCase().includes(qq)) ||
        e.entity?.toLowerCase().includes(qq) ||
        e.user?.toLowerCase().includes(qq) ||
        e.initiatedBy?.email?.toLowerCase().includes(qq) ||
        e.typeLabel?.toLowerCase().includes(qq)

      const matchLevel = levelFilter === 'all' || e.level === levelFilter
      const matchCategory = categoryFilter === 'all' || e.category === categoryFilter
      const matchConnection = connectionFilter === 'all' || e.connectionName === connectionFilter


return matchQ && matchLevel && matchCategory && matchConnection
    })
  }, [events, q, levelFilter, categoryFilter, connectionFilter, isVdcTenant])

  // Stats
  const stats = useMemo(() => {
    const total = filtered.length
    const errors = filtered.filter(e => e.level === 'error').length
    const warnings = filtered.filter(e => e.level === 'warning').length
    const running = filtered.filter(e => e.status === 'running').length


return { total, errors, warnings, running }
  }, [filtered])

  // Handle double-click on row
  const handleRowDoubleClick = (params: GridRowParams<FeedEvent>) => {
    const event = params.row


    // Only open dialog for tasks (not logs)
    if (event.category === 'task') {
      setSelectedTask(event)
      setDialogOpen(true)
    }
  }

  // Close dialog
  const handleCloseDialog = () => {
    setDialogOpen(false)

    // Keep selectedTask for animation, clear after dialog closes
    setTimeout(() => setSelectedTask(null), 300)
  }

  // Colonnes
  const columns = useMemo<GridColDef<FeedEvent>[]>(
    () => [
      {
        field: 'ts',
        headerName: t('eventsPage.columnDate'),
        width: 120,
        renderCell: params => (
          <Tooltip title={new Date(params.row.ts).toLocaleString()}>
            <Typography variant='body2' sx={{ fontSize: 13 }}>
              {timeAgo(params.row.ts, t)}
            </Typography>
          </Tooltip>
        )
      },
      {
        field: 'level',
        headerName: t('eventsPage.columnLevel'),
        width: 100,
        renderCell: params => <LevelChip level={params.row.level} t={t} />
      },
      {
        field: 'category',
        headerName: t('eventsPage.columnType'),
        width: 100,
        renderCell: params => <CategoryChip category={params.row.category} t={t} />
      },
      {
        field: 'typeLabel',
        headerName: t('eventsPage.columnAction'),
        width: 160,
        renderCell: params => (
          <Typography variant='body2' sx={{ fontWeight: 500 }}>
            {formatTaskType(params.row.type, t) || params.row.typeLabel || params.row.type}
          </Typography>
        )
      },
      {
        field: 'entity',
        headerName: t('eventsPage.columnEntity'),
        width: 120,
        renderCell: params => (
          <Typography variant='body2' sx={{ opacity: 0.8 }}>
            {params.row.entity || '—'}
          </Typography>
        )
      },
      // A vDC tenant neither chooses nor reads its hosts: no host column.
      ...(isVdcTenant ? [] : [{
        field: 'node',
        headerName: t('eventsPage.columnNode'),
        width: 150,
        renderCell: (params: GridRenderCellParams<FeedEvent>) => (
          <Typography variant='body2' sx={{ opacity: 0.8 }}>
            {params.row.node}
          </Typography>
        )
      }]),
      {
        field: 'status',
        headerName: t('eventsPage.columnStatus'),
        width: 110,
        renderCell: params => <StatusChip status={params.row.status} t={t} />
      },
      {
        field: 'duration',
        headerName: t('eventsPage.columnDuration'),
        width: 80,
        renderCell: params =>
          params.row.duration ? (
            <Typography variant='body2' sx={{ opacity: 0.7 }}>
              {params.row.duration}
            </Typography>
          ) : null
      },
      {
        field: 'user',
        headerName: t('eventsPage.columnUser'),
        width: 200,
        renderCell: params =>
          params.row.initiatedBy?.email ? (
            // ProxCenter operator first, the technical PVE identity that
            // actually ran the task kept visible underneath (roadmap#41).
            <Box sx={{ minWidth: 0, lineHeight: 1.2 }}>
              <Typography variant='body2' noWrap sx={{ display: 'block' }}>
                {params.row.initiatedBy.email}
              </Typography>
              <Typography variant='caption' noWrap sx={{ display: 'block', opacity: 0.6 }}>
                {params.row.user || '—'}
              </Typography>
            </Box>
          ) : (
            <Typography variant='body2' sx={{ opacity: 0.7 }}>
              {params.row.user || '—'}
            </Typography>
          )
      },
      {
        field: 'message',
        headerName: t('eventsPage.columnMessage'),
        flex: 1,
        minWidth: 250,
        renderCell: params => (
          <Tooltip title={params.row.message}>
            <Typography
              variant='body2'
              sx={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
            >
              {params.row.message}
            </Typography>
          </Tooltip>
        )
      }
    ],
    [t, isVdcTenant]
  )

  // Header Actions, shared by both views
  const header = (
    <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 2, flexShrink: 0 }}>
      <ToggleButtonGroup size='small' exclusive value={view} onChange={(_, next) => setView(next)}>
        <ToggleButton value='recent' sx={{ gap: 0.75, px: 1.5 }}>
          <i className='ri-pulse-line' style={{ fontSize: 16 }} />
          {t('eventsPage.archive.viewRecent')}
        </ToggleButton>
        <ToggleButton value='archive' sx={{ gap: 0.75, px: 1.5 }}>
          <i className='ri-history-line' style={{ fontSize: 16 }} />
          {t('eventsPage.archive.viewArchive')}
        </ToggleButton>
      </ToggleButtonGroup>
      <Button
        variant='outlined'
        size='small'
        startIcon={<i className='ri-refresh-line' />}
        onClick={() => (view === 'archive' ? setArchiveRefreshedAt(Date.now()) : mutate())}
        disabled={view === 'recent' && loading}
      >
        {t('common.refresh')}
      </Button>
    </Box>
  )

  if (view === 'archive') {
    return (
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minHeight: 0 }}>
        {header}
        <TaskArchive refreshedAt={archiveRefreshedAt} />
      </Box>
    )
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minHeight: 0 }}>
      {header}

      {/* Stats */}
      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 2, flexShrink: 0 }}>
        <DonutTotalCard
          title={t('common.total')} value={stats.total}
          segments={[
            { value: stats.running, color: '#2196f3' },
            { value: stats.warnings, color: '#ff9800' },
            { value: stats.errors, color: '#f44336' },
            { value: Math.max(0, stats.total - stats.running - stats.warnings - stats.errors), color: '#4caf50' },
          ]}
        />
        <DonutStatCard title={t('jobs.running')} value={stats.running} total={stats.total} color='#2196f3' />
        <DonutStatCard title={t('alerts.warnings')} value={stats.warnings} total={stats.total} color='#ff9800' />
        <DonutStatCard title={t('common.error')} value={stats.errors} total={stats.total} color='#f44336' />
      </Box>

      {/* Filtres + Table */}
      <Card variant='outlined' sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }}>
        <CardContent sx={{ pb: 0, flexShrink: 0 }}>
          <Stack direction='row' spacing={1.5} sx={{ flexWrap: 'wrap', alignItems: 'center', mb: 2 }}>
            <TextField
              size='small'
              placeholder={t('common.search')}
              value={q}
              onChange={e => setQ(e.target.value)}
              sx={{ minWidth: 200 }}
              slotProps={{ input: {
                startAdornment: (
                  <InputAdornment position='start'>
                    <i className='ri-search-line' />
                  </InputAdornment>
                )
              } }}
            />

            <FormControl size='small' sx={{ minWidth: 120 }}>
              <Select value={levelFilter} onChange={e => setLevelFilter(e.target.value)}>
                <MenuItem value='all'>{t('eventsPage.allLevels')}</MenuItem>
                <MenuItem value='error'>{t('eventsPage.levelError')}</MenuItem>
                <MenuItem value='warning'>{t('eventsPage.levelWarning')}</MenuItem>
                <MenuItem value='info'>{t('eventsPage.levelInfo')}</MenuItem>
              </Select>
            </FormControl>

            <FormControl size='small' sx={{ minWidth: 120 }}>
              <Select value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)}>
                <MenuItem value='all'>{t('eventsPage.allTypes')}</MenuItem>
                <MenuItem value='task'>{t('eventsPage.tasks')}</MenuItem>
                <MenuItem value='log'>{t('eventsPage.logs')}</MenuItem>
              </Select>
            </FormControl>

            <FormControl size='small' sx={{ minWidth: 160 }}>
              <Select value={connectionFilter} onChange={e => setConnectionFilter(e.target.value)}>
                <MenuItem value='all'>{t('eventsPage.allConnections')}</MenuItem>
                {connections
                  .filter(c => c !== 'all')
                  .map(c => (
                    <MenuItem key={c} value={c}>
                      {c}
                    </MenuItem>
                  ))}
              </Select>
            </FormControl>

            <Button
              variant='outlined'
              size='small'
              onClick={() => {
                setQ('')
                setLevelFilter('all')
                setCategoryFilter('all')
                setConnectionFilter('all')
              }}
            >
              {t('common.reset')}
            </Button>

            <Typography variant='body2' sx={{ ml: 'auto', opacity: 0.6 }}>
              {t('eventsPage.eventsCount', { count: filtered.length })}
            </Typography>
          </Stack>
        </CardContent>

        <Box sx={{ flex: 1, minHeight: 0, position: 'relative' }}>
          {error ? (
            <Box sx={{ p: 2 }}>
              <Alert severity='error'>{t('common.error')}: {error.message}</Alert>
            </Box>
          ) : !loading && filtered.length === 0 ? (
            <EmptyState
              icon="ri-calendar-event-line"
              title={t('emptyState.noEvents')}
              description={t('emptyState.noEventsDesc')}
              size="large"
            />
          ) : (
            <Box sx={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
              <DataGrid
                rows={filtered}
                columns={columns}
                loading={loading}
                getRowId={row => row.id}
                density='compact'
                pageSizeOptions={[25, 50, 100]}
                initialState={{ pagination: { paginationModel: { pageSize: 25 } } }}
                disableRowSelectionOnClick
                onRowDoubleClick={handleRowDoubleClick}
                getRowClassName={(params) => {
                  if (params.row.status === 'running') return 'row-running'
                  if (params.row.level === 'error' || (params.row.status && params.row.status !== 'OK' && !params.row.status.includes('WARNINGS'))) return 'row-error'
                  if (params.row.level === 'warning' || params.row.status?.includes('WARNINGS')) return 'row-warning'
                  return ''
                }}
                sx={{
                  border: 'none',
                  '& .MuiDataGrid-row': {
                    minHeight: '36px !important',
                    maxHeight: '36px !important',
                    cursor: 'pointer',
                    '&:hover': {
                      bgcolor: 'action.hover'
                    }
                  },
                  '& .row-running': {
                    bgcolor: alpha(theme.palette.primary.main, 0.05),
                  },
                  '& .row-error': {
                    bgcolor: alpha(theme.palette.error.main, 0.06),
                  },
                  '& .row-warning': {
                    bgcolor: alpha(theme.palette.warning.main, 0.05),
                  },
                  '& .MuiDataGrid-cell': {
                    display: 'flex',
                    alignItems: 'center',
                    py: 0.5,
                  },
                  '& .MuiDataGrid-columnHeaders': {
                    borderBottom: '1px solid',
                    borderColor: 'divider'
                  }
                }}
              />
            </Box>
          )}
        </Box>
      </Card>

      {/* Task Detail Dialog */}
      <TaskDetailDialog
        open={dialogOpen}
        task={selectedTask}
        onClose={handleCloseDialog}
      />
    </Box>
  )
}
