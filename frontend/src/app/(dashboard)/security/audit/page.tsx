'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  FormControl,
  InputAdornment,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import { DataGrid } from '@mui/x-data-grid'
import type { ChipProps } from '@mui/material'
import type { GridColDef } from '@mui/x-data-grid'
import { PieChart, Pie, Cell } from 'recharts'
import ChartContainer from '@/components/ChartContainer'

import { getDateLocale } from '@/lib/i18n/date'
import { usePageTitle } from '@/contexts/PageTitleContext'
import AuditActorCell, { auditActorText, auditActorValueGetter } from '@/components/security/AuditActorCell'
import { vdiActionText, vdiAuditText } from '@/components/vdi/auditText'
import VdiAuditCell, { hasVdiDetails } from '@/components/vdi/VdiAuditCell'

import { toCsv } from './csv'

import type { AuditLogRow, AuditResponse } from './types'
import type { AuditRetentionPolicy } from '@/lib/compliance/policies'

type Translate = ReturnType<typeof useTranslations>

interface CategoryConfig {
  labelKey: string
  icon: string
  color: ChipProps['color']
}

/* --------------------------------
   Constants
-------------------------------- */

const CATEGORIES: Record<string, CategoryConfig> = {
  auth: { labelKey: 'audit.categories.authentication', icon: 'ri-lock-line', color: 'primary' },
  users: { labelKey: 'audit.categories.users', icon: 'ri-user-line', color: 'secondary' },
  connections: { labelKey: 'audit.categories.connections', icon: 'ri-server-line', color: 'info' },
  vms: { labelKey: 'audit.categories.vms', icon: 'ri-computer-line', color: 'success' },
  containers: { labelKey: 'audit.categories.containers', icon: 'ri-instance-line', color: 'warning' },
  nodes: { labelKey: 'audit.categories.nodes', icon: 'ri-database-2-line', color: 'error' },
  storage: { labelKey: 'audit.categories.storage', icon: 'ri-hard-drive-2-line', color: 'default' },
  backups: { labelKey: 'audit.categories.backups', icon: 'ri-shield-check-line', color: 'success' },
  settings: { labelKey: 'audit.categories.settings', icon: 'ri-settings-3-line', color: 'default' },
  system: { labelKey: 'audit.categories.system', icon: 'ri-terminal-box-line', color: 'error' },
  firewall: { labelKey: 'audit.categories.firewall', icon: 'ri-shield-flash-line', color: 'warning' },
  ha: { labelKey: 'audit.categories.ha', icon: 'ri-heart-pulse-line', color: 'info' },
  cluster: { labelKey: 'audit.categories.cluster', icon: 'ri-stack-line', color: 'primary' },
  automation: { labelKey: 'audit.categories.automation', icon: 'ri-robot-line', color: 'secondary' },
  replication: { labelKey: 'audit.categories.replication', icon: 'ri-file-copy-2-line', color: 'info' },
  k8s: { labelKey: 'audit.categories.kubernetes', icon: 'ri-ship-2-line', color: 'primary' },
  alerts: { labelKey: 'audit.categories.alerts', icon: 'ri-alarm-warning-line', color: 'warning' },
}

const ACTION_KEYS: Record<string, string> = {
  // Auth
  login: 'audit.actions.login',
  logout: 'audit.actions.logout',
  login_failed: 'audit.actions.loginFailed',
  login_locked: 'audit.actions.loginLocked',
  login_unlocked: 'audit.actions.loginUnlocked',
  password_changed: 'audit.actions.passwordChange', // NOSONAR: action key, not a credential

  // CRUD
  create: 'audit.actions.create',
  read: 'audit.actions.read',
  update: 'audit.actions.update',
  delete: 'audit.actions.delete',

  // VM actions
  start: 'audit.actions.start',
  stop: 'audit.actions.stop',
  restart: 'audit.actions.restart',
  suspend: 'audit.actions.suspend',
  resume: 'audit.actions.resume',
  migrate: 'audit.actions.migrate',
  clone: 'audit.actions.clone',
  snapshot: 'audit.actions.snapshot',
  backup: 'audit.actions.backup',
  restore: 'audit.actions.restore',
  'console.open': 'audit.actions.consoleOpen',
  'console.close': 'audit.actions.consoleClose',

  // Other
  export: 'audit.actions.export',
  import: 'audit.actions.import',
  test: 'audit.actions.test',
  enable: 'audit.actions.enable',
  disable: 'audit.actions.disable',
  audit_purge: 'audit.actions.auditPurge',
  'license.usage.reset': 'audit.actions.licenseUsageReset',

  // Route wrapper verbs (#1105)
  upgrade: 'audit.actions.upgrade',
  reboot: 'audit.actions.reboot',
  shutdown: 'audit.actions.shutdown',
  maintenance: 'audit.actions.maintenance',
  execute: 'audit.actions.execute',
  apply: 'audit.actions.apply',
  sync: 'audit.actions.sync',
  run: 'audit.actions.run',
  acknowledge: 'audit.actions.acknowledge',
  resolve: 'audit.actions.resolve',
  failover: 'audit.actions.failover',
  failback: 'audit.actions.failback',
  cancel: 'audit.actions.cancel',

  // Orchestrator rows (#1105)
  'drs.migrate': 'audit.actions.drsMigrate',
  'rolling.start': 'audit.actions.rollingStart',
  'rolling.step': 'audit.actions.rollingStep',
  'rolling.finish': 'audit.actions.rollingFinish',
  'drain.start': 'audit.actions.drainStart',
  'drain.step': 'audit.actions.drainStep',
  'drain.finish': 'audit.actions.drainFinish',
  'replication.sync': 'audit.actions.replicationSync',
  'replication.fix': 'audit.actions.replicationFix',
  'drill.run': 'audit.actions.drillRun',

  // Kubernetes
  health: 'audit.actions.health',
  logs: 'audit.actions.logs',
  cordon: 'audit.actions.cordon',
  drain: 'audit.actions.drain',
  scale: 'audit.actions.scale',
  rollback: 'audit.actions.rollback',

  // Approved assistant actions (roadmap#188)
  'ai.action': 'audit.actions.aiAction',
}

/* --------------------------------
   Helpers
-------------------------------- */

function actionText(t: Translate, action: string) {
  if (action?.startsWith('vdi.')) return vdiActionText(t, action)
  return ACTION_KEYS[action] ? t(ACTION_KEYS[action]) : action
}

function formatDate(dateStr: string, locale: string) {
  if (!dateStr) return '—'
  const date = new Date(dateStr)


return date.toLocaleString(locale, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function timeAgo(dateStr: string, t: Translate, locale: string) {
  if (!dateStr) return '—'
  const now = new Date()
  const date = new Date(dateStr)
  const diff = Math.floor((now.getTime() - date.getTime()) / 1000)

  if (diff < 60) return t('time.secondsAgo')
  if (diff < 3600) return t('time.minutesAgo', { count: Math.floor(diff / 60) })
  if (diff < 86400) return t('time.hoursAgo', { count: Math.floor(diff / 3600) })
  if (diff < 604800) return t('time.daysAgo', { count: Math.floor(diff / 86400) })

return formatDate(dateStr, locale)
}

/* --------------------------------
   Components
-------------------------------- */

function CategoryChip({ category, t }: Readonly<{ category: string; t: Translate }>) {
  const cfg: Omit<CategoryConfig, 'labelKey'> & { labelKey: string | null } = CATEGORIES[category] || { labelKey: null, icon: 'ri-question-line', color: 'default' }
  const label = cfg.labelKey ? t(cfg.labelKey) : category


return (
    <Chip
      size='small'
      label={label}
      color={cfg.color}
      variant='outlined'
      icon={<i className={cfg.icon} style={{ fontSize: 14 }} />}
    />
  )
}

function StatusChip({ status, t }: Readonly<{ status: string; t: Translate }>) {
  const config: Record<string, { label: string; color: ChipProps['color'] }> = {
    success: { label: t('common.success'), color: 'success' },
    failure: { label: t('common.error'), color: 'error' },
    warning: { label: t('common.warning'), color: 'warning' },
  }

  const cfg = config[status] || { label: status, color: 'default' }


return <Chip size='small' label={cfg.label} color={cfg.color} />
}

function DetailsCell({ details, errorMessage }: Readonly<{ details: string | Record<string, unknown> | null; errorMessage: string | null }>) {
  if (errorMessage) {
    return (
      <Tooltip title={errorMessage}>
        <Typography variant='body2' sx={{ color: 'error.main', cursor: 'help' }}>
          {errorMessage.substring(0, 50)}{errorMessage.length > 50 ? '...' : ''}
        </Typography>
      </Tooltip>
    )
  }
  
  if (!details) return <Typography variant='body2' sx={{ opacity: 0.5 }}>—</Typography>
  
  try {
    const parsed: Record<string, unknown> = typeof details === 'string' ? JSON.parse(details) : details

    const preview = Object.entries(parsed)
      .slice(0, 2)
      .map(([k, v]) => `${k}: ${v}`)
      .join(', ')
    
    return (
      <Tooltip title={<pre style={{ margin: 0 }}>{JSON.stringify(parsed, null, 2)}</pre>}>
        <Typography variant='body2' sx={{ opacity: 0.7, cursor: 'help' }}>
          {preview.substring(0, 40)}{preview.length > 40 ? '...' : ''}
        </Typography>
      </Tooltip>
    )
  } catch {
    return <Typography variant='body2' sx={{ opacity: 0.5 }}>{String(details).substring(0, 40)}</Typography>
  }
}

/* --------------------------------
   Stats Cards
-------------------------------- */

function DonutCard({ title, value, total, color }: Readonly<{ title: string; value: number; total: number; color: string }>) {
  const remainder = Math.max(0, total - value)

  return (
    <Card variant='outlined'>
      <CardContent sx={{ py: 1.5, px: 2, display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <Box sx={{ width: 52, height: 52, flexShrink: 0 }}>
          <ChartContainer>
            <PieChart>
              <Pie
                data={[{ value: value || 0 }, { value: remainder || 1 }]}
                dataKey='value'
                cx='50%' cy='50%'
                innerRadius={14} outerRadius={24}
                strokeWidth={0}
                startAngle={90} endAngle={-270}
              >
                <Cell fill={color} />
                <Cell fill='rgba(255,255,255,0.08)' />
              </Pie>
            </PieChart>
          </ChartContainer>
        </Box>
        <Box>
          <Typography variant='caption' sx={{ opacity: 0.6 }}>{title}</Typography>
          <Typography variant='h5' sx={{ fontWeight: 700 }}>{value}</Typography>
        </Box>
      </CardContent>
    </Card>
  )
}

function StatsCards({ logs, t }: Readonly<{ logs: AuditLogRow[]; t: Translate }>) {
  const stats = useMemo(() => {
    const today = new Date()

    today.setHours(0, 0, 0, 0)

    const logsToday = logs.filter(l => new Date(l.timestamp) >= today)
    const failures = logs.filter(l => l.status === 'failure')
    const authLogs = logs.filter(l => l.category === 'auth')

    return {
      total: logs.length,
      today: logsToday.length,
      failures: failures.length,
      auth: authLogs.length,
    }
  }, [logs])

  const totalSegments = [
    { value: stats.today, color: '#2196f3' },
    { value: stats.failures, color: '#f44336' },
    { value: stats.auth, color: '#7c3aed' },
    { value: Math.max(0, stats.total - stats.today - stats.failures - stats.auth), color: '#4caf50' },
  ].filter(s => s.value > 0)

  if (totalSegments.length === 0) totalSegments.push({ value: 1, color: 'rgba(255,255,255,0.08)' })

  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 2 }}>
      <Card variant='outlined'>
        <CardContent sx={{ py: 1.5, px: 2, display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <Box sx={{ width: 52, height: 52, flexShrink: 0 }}>
            <ChartContainer>
              <PieChart>
                <Pie
                  data={totalSegments}
                  dataKey='value'
                  cx='50%' cy='50%'
                  innerRadius={14} outerRadius={24}
                  strokeWidth={0}
                  startAngle={90} endAngle={-270}
                >
                  {totalSegments.map((s, i) => <Cell key={i} fill={s.color} />)}
                </Pie>
              </PieChart>
            </ChartContainer>
          </Box>
          <Box>
            <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('audit.totalEvents')}</Typography>
            <Typography variant='h5' sx={{ fontWeight: 700 }}>{stats.total}</Typography>
          </Box>
        </CardContent>
      </Card>
      <DonutCard title={t('audit.today')} value={stats.today} total={stats.total} color='#2196f3' />
      <DonutCard title={t('common.error')} value={stats.failures} total={stats.total} color='#f44336' />
      <DonutCard title={t('audit.categories.authentication')} value={stats.auth} total={stats.total} color='#7c3aed' />
    </Box>
  )
}

/* --------------------------------
   Main Page
-------------------------------- */

export default function AuditPage() {
  const t = useTranslations()
  const dateLocale = getDateLocale(useLocale())
  const [logs, setLogs] = useState<AuditLogRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [total, setTotal] = useState(0)
  const [retention, setRetention] = useState<AuditRetentionPolicy | null>(null)

  const { setPageInfo } = usePageTitle()

  useEffect(() => {
    setPageInfo(t('audit.title'), t('navigation.auditLogs'), 'ri-file-search-line')

return () => setPageInfo('', '', '')
  }, [setPageInfo, t])

  // Whether the retention sweeper trims this journal, read from a route the
  // audit permission can see (the policy itself needs the compliance one).
  // Best-effort: without an answer the page simply shows no notice.
  useEffect(() => {
    let cancelled = false

    void fetch('/api/v1/audit/retention')
      .then(res => (res.ok ? res.json() : null))
      .then(json => {
        if (!cancelled && json?.data?.autoCleanup) setRetention(json.data)
      })
      .catch(() => {})

    return () => { cancelled = true }
  }, [])

  // Filters
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('all')
  const [status, setStatus] = useState('all')
  const [paginationModel, setPaginationModel] = useState({ page: 0, pageSize: 25 })

  const loadLogs = async () => {
    try {
      setLoading(true)
      
      const params = new URLSearchParams({
        limit: String(paginationModel.pageSize),
        offset: String(paginationModel.page * paginationModel.pageSize),
      })
      
      if (search) params.set('search', search)
      if (category !== 'all') params.set('category', category)
      if (status !== 'all') params.set('status', status)

      const res = await fetch(`/api/v1/audit?${params}`)
      const data: AuditResponse = await res.json()

      if (!res.ok) {
        setError(data.error || t('common.error'))

return
      }

      setError('')
      setLogs(data.data || [])
      setTotal(data.meta?.total || 0)
    } catch (e) {
      setError(t('errors.loadingError'))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadLogs()
  }, [paginationModel, category, status])

  // Recherche avec debounce. The first run is skipped: the effect above
  // already loads the page on mount.
  const searchedOnce = useRef(false)

  useEffect(() => {
    if (!searchedOnce.current) {
      searchedOnce.current = true

      return
    }

    const timer = setTimeout(() => {
      if (paginationModel.page === 0) {
        void loadLogs()
      } else {
        setPaginationModel(prev => ({ ...prev, page: 0 }))
      }
    }, 300)

    
return () => clearTimeout(timer)
  }, [search])

  const handleReset = () => {
    setSearch('')
    setCategory('all')
    setStatus('all')
    setPaginationModel({ page: 0, pageSize: 25 })
  }

  const handleExport = () => {
    // Export CSV basique
    const headers = [t('audit.csvDate'), t('audit.csvUser'), t('audit.csvAction'), t('audit.csvCategory'), t('audit.csvResource'), t('audit.csvStatus'), t('audit.csvIp')]

    const rows = logs.map(l => [
      formatDate(l.timestamp, dateLocale),
      auditActorText(l, { deletedToken: t('settings.apiTokens.deletedToken'), system: '—' }),
      actionText(t, l.action),
      CATEGORIES[l.category]?.labelKey ? t(CATEGORIES[l.category].labelKey) : l.category,
      l.resource_name || l.resource_id || '—',
      l.status,
      l.ip_address || '—',
    ])
    
    // Every cell quoted and formula-safe: the actor column carries what a
    // failed login typed, which may start with "=" (see ./csv.ts).
    const csv = toCsv([headers, ...rows])
    const blob = new Blob([csv], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')

    a.href = url
    a.download = `audit-${new Date().toISOString().split('T')[0]}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  const columns = useMemo<GridColDef<AuditLogRow>[]>(
    () => [
      {
        field: 'timestamp',
        headerName: t('common.date'),
        width: 160,
        renderCell: params => (
          <Tooltip title={formatDate(params.row.timestamp, dateLocale)}>
            <Typography variant='body2' sx={{ cursor: 'help' }}>
              {timeAgo(params.row.timestamp, t, dateLocale)}
            </Typography>
          </Tooltip>
        ),
      },
      {
        field: 'user_email',
        headerName: t('navigation.users'),
        width: 250,
        // A token-written row names the token (key icon, name and prefix);
        // sorting and filtering read that same text.
        valueGetter: auditActorValueGetter({
          deletedToken: t('settings.apiTokens.deletedToken'),
          system: t('audit.categories.system'),
        }),
        renderCell: params => <AuditActorCell row={params.row} />,
      },
      {
        field: 'action',
        headerName: t('common.actions'),
        width: 140,
        renderCell: params => (
          params.row.action?.startsWith('vdi.') ? (
            // Longer than the column.
            <Tooltip title={actionText(t, params.row.action)}>
              <Typography variant='body2' noWrap sx={{ fontWeight: 500 }}>{actionText(t, params.row.action)}</Typography>
            </Tooltip>
          ) : (
            <Typography variant='body2' sx={{ fontWeight: 500 }}>{actionText(t, params.row.action)}</Typography>
          )
        ),
      },
      {
        field: 'category',
        headerName: t('audit.category'),
        width: 150,
        renderCell: params => <CategoryChip category={params.row.category} t={t} />,
      },
      {
        field: 'resource',
        headerName: t('navigation.resources'),
        flex: 1,
        minWidth: 180,
        renderCell: params => {
          const resourceType = params.row.resource_type
          const resourceName = params.row.resource_name
          const resourceId = params.row.resource_id

          if (!resourceType && !resourceName && !resourceId) {
            return <Typography variant='body2' sx={{ opacity: 0.5 }}>—</Typography>
          }

          return (
            <Box sx={{ display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
              <Typography variant='body2' sx={{ lineHeight: 1.2 }}>
                {resourceName || resourceId || '—'}
              </Typography>
              {resourceType && (
                <Typography variant='caption' sx={{ opacity: 0.5, lineHeight: 1.2 }}>
                  {resourceType}
                </Typography>
              )}
            </Box>
          )
        },
      },
      {
        field: 'status',
        headerName: t('common.status'),
        width: 100,
        renderCell: params => <StatusChip status={params.row.status} t={t} />,
      },
      {
        field: 'details',
        headerName: t('common.details'),
        width: 180,
        renderCell: params => hasVdiDetails(params.row) ? (
          <VdiAuditCell row={params.row} tabIndex={params.tabIndex} />
        ) : (
          <DetailsCell details={params.row.details} errorMessage={params.row.error_message && vdiAuditText(t, { ...params.row, error_message: params.row.error_message })} />
        ),
      },
      {
        field: 'ip_address',
        headerName: 'IP',
        width: 130,
        renderCell: params => (
          <Typography variant='body2' sx={{ opacity: 0.6, fontFamily: 'monospace', fontSize: 12 }}>
            {params.row.ip_address || '—'}
          </Typography>
        ),
      },
    ],
    [t, dateLocale]
  )

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minHeight: 0 }}>
      {/* Header Actions */}
      <Box sx={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 1, flexShrink: 0 }}>
        {retention && (
          <Typography variant='caption' sx={{ mr: 'auto', opacity: 0.6, display: 'flex', alignItems: 'center', gap: 0.5 }}>
            <i className='ri-time-line' />
            {t('audit.retentionNotice', { days: retention.retentionDays })}
          </Typography>
        )}
        <Button
          variant='outlined'
          size='small'
          startIcon={<i className='ri-refresh-line' />}
          onClick={loadLogs}
        >
          {t('common.refresh')}
        </Button>
        <Button
          variant='outlined'
          size='small'
          startIcon={<i className='ri-download-line' />}
          onClick={handleExport}
          disabled={logs.length === 0}
        >
          {t('common.export')} CSV
        </Button>
      </Box>

      {/* Stats */}
      <StatsCards logs={logs} t={t} />

      {/* Filters + Table */}
      <Card variant='outlined' sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }}>
        <CardContent sx={{ pb: 0, flexShrink: 0 }}>
          <Stack direction='row' spacing={1.5} sx={{ flexWrap: 'wrap', alignItems: 'center', mb: 2 }}>
            <TextField
              size='small'
              placeholder={t('common.search')}
              value={search}
              onChange={e => setSearch(e.target.value)}
              sx={{ minWidth: 220 }}
              slotProps={{ input: {
                startAdornment: (
                  <InputAdornment position='start'>
                    <i className='ri-search-line' />
                  </InputAdornment>
                ),
              } }}
            />

            <FormControl size='small' sx={{ minWidth: 150 }}>
              <InputLabel>{t('audit.category')}</InputLabel>
              <Select
                value={category}
                label={t('audit.category')}
                onChange={e => setCategory(e.target.value)}
              >
                <MenuItem value='all'>{t('common.all')}</MenuItem>
                {Object.entries(CATEGORIES).map(([key, cfg]) => (
                  <MenuItem key={key} value={key}>{t(cfg.labelKey)}</MenuItem>
                ))}
              </Select>
            </FormControl>

            <FormControl size='small' sx={{ minWidth: 120 }}>
              <InputLabel>{t('common.status')}</InputLabel>
              <Select
                value={status}
                label={t('common.status')}
                onChange={e => setStatus(e.target.value)}
              >
                <MenuItem value='all'>{t('common.all')}</MenuItem>
                <MenuItem value='success'>{t('common.success')}</MenuItem>
                <MenuItem value='failure'>{t('common.error')}</MenuItem>
                <MenuItem value='warning'>{t('common.warning')}</MenuItem>
              </Select>
            </FormControl>

            <Button variant='outlined' size='small' onClick={handleReset}>
              {t('common.reset')}
            </Button>

            <Typography variant='body2' sx={{ ml: 'auto', opacity: 0.6 }}>
              {total} {t('navigation.events').toLowerCase()}
            </Typography>
          </Stack>
        </CardContent>

        {error && (
          <Alert severity='error' sx={{ mx: 2, mb: 2 }}>{error}</Alert>
        )}

        <Box sx={{ flex: 1, minHeight: 0, position: 'relative' }}>
          <Box sx={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
            <DataGrid
              rows={logs}
              columns={columns}
              loading={loading}
              paginationModel={paginationModel}
              onPaginationModelChange={setPaginationModel}
              pageSizeOptions={[25, 50, 100]}
              paginationMode='server'
              rowCount={total}
              disableRowSelectionOnClick
              density='compact'
              sx={{
                border: 'none',
                '& .MuiDataGrid-row': {
                  minHeight: '36px !important',
                  maxHeight: '36px !important',
                },
                '& .MuiDataGrid-cell': {
                  display: 'flex',
                  alignItems: 'center',
                  py: 0.5,
                },
                '& .MuiDataGrid-columnHeaders': {
                  borderBottom: '1px solid',
                  borderColor: 'divider',
                },
              }}
            />
          </Box>
        </Box>
      </Card>
    </Box>
  )
}
