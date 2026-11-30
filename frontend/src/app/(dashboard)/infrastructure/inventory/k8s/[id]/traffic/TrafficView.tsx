'use client'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Chip, CircularProgress, FormControlLabel, InputAdornment, MenuItem, Select, Switch, Table, TableBody, TableCell,
  TableHead, TablePagination, TableRow, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import type { TrafficEdge, TrafficNode, TrafficReport } from '@/lib/k8s/traffic/model'
import { SMALL_SELECT_SX } from '@/components/settings/destinations/DestinationDialogParts'
import { usePaginationLabels } from '../usePaginationLabels'
import { KindIcon } from '../KindIcon'
import { TrafficGraph } from './TrafficGraph'
import { TrafficEdgeDrawer } from './TrafficEdgeDrawer'
import { KNOWN_IDENTITIES, PAGE_SIZES, TRAFFIC_ICON, filterTraffic, nodeIcon, portsLabel, readErrorKey } from './trafficUi'

type Mode = 'graph' | 'list'
const CELL_SX = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const
const CONTROL_SX = { height: 35.9 } as const

function NodeCell({ node, label }: { node?: TrafficNode; label: string }) {
  const { icon, iconImg } = nodeIcon(node ?? { kind: 'identity' })
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
      <KindIcon icon={icon} iconImg={iconImg} size={16} />
      <Tooltip title={node?.namespace ? `${node.namespace}/${label}` : label}>
        <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>{label}</Typography>
      </Tooltip>
      {node?.namespace && <Typography variant="caption" color="text.secondary" noWrap>{node.namespace}</Typography>}
    </Box>
  )
}

/** Who talks to whom in the cluster, from Hubble's latest flows: a graph, or a list of pairs. */
export function TrafficView({ clusterId, namespace, refreshTick = 0 }: { clusterId: string; namespace: string; refreshTick?: number }) {
  const t = useTranslations('kubernetes.traffic')
  const locale = useLocale()
  const pager = usePaginationLabels()
  const [mode, setMode] = useState<Mode>('graph')
  const [verdict, setVerdict] = useState<'all' | 'dropped'>('all')
  const [system, setSystem] = useState(false)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[1])
  const [open, setOpen] = useState<TrafficEdge | null>(null)
  // The last answer and the query it answers: loading while it answers another one.
  const [loaded, setLoaded] = useState<{ key: string; report: TrafficReport | null; error: string | null } | null>(null)
  const queryKey = `${namespace}/${refreshTick}`

  useEffect(() => {
    const ac = new AbortController()
    const key = `${namespace}/${refreshTick}`
    const q = namespace ? `?namespace=${encodeURIComponent(namespace)}` : ''
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/traffic${q}`, { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        setLoaded(res.ok ? { key, report: body, error: null } : { key, report: null, error: body?.error ?? 'unreachable' })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ key, report: null, error: 'unreachable' }) })
    return () => ac.abort()
  }, [clusterId, namespace, refreshTick])

  const loading = loaded?.key !== queryKey
  const report = loaded?.report ?? null
  const error = loaded?.error ?? null
  const shown = useMemo(
    () => (report ? filterTraffic(report, { system, dropsOnly: verdict === 'dropped', search }) : { nodes: [], edges: [] }),
    [report, system, verdict, search],
  )
  const byId = useMemo(() => new Map((report?.nodes ?? []).map(n => [n.id, n])), [report])

  const nodeLabel = useCallback((n: TrafficNode) => {
    if (n.kind === 'world') return t('node.world')
    if (n.kind === 'identity') return (KNOWN_IDENTITIES as readonly string[]).includes(n.name) ? t(`identity.${n.name}`) : n.name
    return n.name
  }, [t])
  const nodeCaption = useCallback((n: TrafficNode) => {
    if (n.namespace) return n.workloadKind ? `${n.workloadKind} · ${n.namespace}` : n.namespace
    return n.kind === 'world' ? t('node.worldHint') : t('node.identityHint')
  }, [t])
  const labelOf = useCallback((n: TrafficNode | undefined, id: string) => (n ? nodeLabel(n) : id), [nodeLabel])

  const rows = shown.edges
  const visible = rows.slice(page * pageSize, (page + 1) * pageSize)
  const time = (ms?: number) => (ms ? new Date(ms).toLocaleTimeString(locale) : '')
  const dropped = shown.edges.reduce((sum, e) => sum + e.dropped, 0)

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, flex: 1, minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexShrink: 0 }}>
        <i className={TRAFFIC_ICON} style={{ fontSize: 20 }} />
        <Typography variant="h6" sx={{ fontSize: '1rem' }}>{t('title')}</Typography>
        {report && <Chip size="small" variant="outlined" label={t('flowCount', { count: report.flows })} />}
        {report && dropped > 0 && <Chip size="small" variant="outlined" color="error" label={t('droppedCount', { count: dropped })} />}
        {loading && <CircularProgress size={16} />}
        <Box sx={{ flex: 1 }} />
        <ToggleButtonGroup size="small" exclusive value={mode} onChange={(_, v) => v && setMode(v)} sx={{ '& .MuiToggleButton-root': CONTROL_SX }}>
          <ToggleButton value="graph" aria-label={t('mode.graph')}><Tooltip title={t('mode.graph')}><i className="ri-share-line" /></Tooltip></ToggleButton>
          <ToggleButton value="list" aria-label={t('mode.list')}><Tooltip title={t('mode.list')}><i className="ri-list-check" /></Tooltip></ToggleButton>
        </ToggleButtonGroup>
        <Select
          size="small"
          value={verdict}
          onChange={e => { setVerdict(e.target.value as 'all' | 'dropped'); setPage(0) }}
          sx={{ minWidth: 170, ...SMALL_SELECT_SX }}
          inputProps={{ 'aria-label': t('verdict.label') }}
        >
          <MenuItem value="all">{t('verdict.all')}</MenuItem>
          <MenuItem value="dropped">{t('verdict.dropped')}</MenuItem>
        </Select>
        <FormControlLabel
          sx={{ mr: 0, whiteSpace: 'nowrap' }}
          control={<Switch size="small" checked={system} onChange={e => { setSystem(e.target.checked); setPage(0) }} />}
          label={<Typography variant="body2">{t('system')}</Typography>}
        />
        <TextField
          size="small"
          value={search}
          onChange={e => { setSearch(e.target.value); setPage(0) }}
          placeholder={t('search')}
          sx={{ width: 220 }}
          slotProps={{
            input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" /></InputAdornment> },
            htmlInput: { 'aria-label': t('search') },
          }}
        />
      </Box>

      {error && <Alert severity="error">{t(`error.${readErrorKey(error)}`)}</Alert>}
      {report?.truncated && <Alert severity="info">{t('truncated')}</Alert>}
      {report && rows.length === 0 && <Typography color="text.secondary">{t(report.edges.length ? 'emptyFiltered' : 'empty')}</Typography>}

      {report && rows.length > 0 && mode === 'graph' && (
        <Box sx={{ flex: 1, minHeight: 420, border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden' }}>
          <TrafficGraph nodes={shown.nodes} edges={shown.edges} labelOf={nodeLabel} captionOf={nodeCaption} onEdgeClick={setOpen} />
        </Box>
      )}

      {report && rows.length > 0 && mode === 'list' && (
        <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
          <Table size="small" sx={{ tableLayout: 'fixed', '& td': CELL_SX }}>
            <TableHead>
              <TableRow>
                <TableCell>{t('col.source')}</TableCell>
                <TableCell sx={{ width: 28 }} />
                <TableCell>{t('col.destination')}</TableCell>
                <TableCell sx={{ width: '16%' }}>{t('col.ports')}</TableCell>
                <TableCell align="right" sx={{ width: 90 }}>{t('col.flows')}</TableCell>
                <TableCell align="right" sx={{ width: 90 }}>{t('col.dropped')}</TableCell>
                <TableCell align="right" sx={{ width: 110 }}>{t('col.lastSeen')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {visible.map(e => (
                <TableRow key={e.id} hover onClick={() => setOpen(e)} sx={{ cursor: 'pointer' }}>
                  <TableCell><NodeCell node={byId.get(e.source)} label={labelOf(byId.get(e.source), e.source)} /></TableCell>
                  <TableCell sx={{ px: 0, color: e.dropped ? 'error.main' : 'text.secondary' }}><i className="ri-arrow-right-line" /></TableCell>
                  <TableCell><NodeCell node={byId.get(e.target)} label={labelOf(byId.get(e.target), e.target)} /></TableCell>
                  <TableCell><Tooltip title={portsLabel(e, 20)}><span>{portsLabel(e)}</span></Tooltip></TableCell>
                  <TableCell align="right">{e.flows.toLocaleString(locale)}</TableCell>
                  <TableCell align="right" sx={{ color: e.dropped ? 'error.main' : undefined, fontWeight: e.dropped ? 600 : undefined }}>{e.dropped.toLocaleString(locale)}</TableCell>
                  <TableCell align="right">{time(e.lastSeen)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <TablePagination
            {...pager}
            sx={{ flexShrink: 0 }}
            component="div"
            count={rows.length}
            page={page}
            onPageChange={(_, p) => setPage(p)}
            rowsPerPage={pageSize}
            rowsPerPageOptions={PAGE_SIZES}
            onRowsPerPageChange={e => { setPageSize(Number(e.target.value)); setPage(0) }}
          />
        </Box>
      )}

      {report && (
        <Typography variant="caption" color="text.secondary" sx={{ flexShrink: 0 }}>
          {report.since ? t('footnote', { since: time(report.since), until: time(report.until) }) : t('footnoteNoTime')}
        </Typography>
      )}

      <TrafficEdgeDrawer edge={open} nodes={byId} labelOf={labelOf} onClose={() => setOpen(null)} />
    </Box>
  )
}
