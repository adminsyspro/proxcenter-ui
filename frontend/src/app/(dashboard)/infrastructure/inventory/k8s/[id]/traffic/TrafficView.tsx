'use client'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Checkbox, Chip, FormControlLabel, InputAdornment, MenuItem, Select, Switch, Table, TableBody, TableCell,
  TableHead, TablePagination, TableRow, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import type { TrafficEdgeKind, TrafficNode, TrafficReport } from '@/lib/k8s/traffic/model'
import { ISTIO_WINDOWS, type IstioWindow } from '@/lib/k8s/traffic/istio'
import { SMALL_SELECT_SX } from '@/components/settings/destinations/DestinationDialogParts'
import { usePaginationLabels } from '../usePaginationLabels'
import { KindIcon } from '../KindIcon'
import { TrafficGraph, type Selection } from './TrafficGraph'
import { TrafficPanel, type PanelContext } from './TrafficPanel'
import { viewGraph, type Rendering } from './trafficLayout'
import { MtlsMark } from './TrafficPanel'
import { EDGE_COLORS, FILTERED_KINDS, KNOWN_IDENTITIES, PAGE_SIZES, STATUS_LOOK, TRAFFIC_ICON, filterTraffic, nodeIcon, portsLabel, readErrorKey } from './trafficUi'
import K8sSpinner from '@/components/k8s/K8sSpinner'

type Mode = Rendering | 'list'
const MODES: { mode: Mode; icon: string }[] = [
  { mode: 'groups', icon: 'ri-folders-line' },
  { mode: 'workloads', icon: 'ri-share-line' },
  { mode: 'list', icon: 'ri-list-check' },
]
const MODE_KEY = 'pxc.k8s.traffic.mode'
const CELL_SX = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const
const CONTROL_SX = { height: 35.9 } as const

function storedMode(): Mode {
  try {
    const v = globalThis.localStorage?.getItem(MODE_KEY)
    return v === 'workloads' || v === 'list' ? v : 'groups'
  } catch {
    return 'groups'
  }
}

/** The line a pair kind is drawn with: the legend of the map, as in the micro-segmentation's toolbar. */
function Swatch({ kind }: { kind: TrafficEdgeKind }) {
  return <Box component="span" aria-hidden sx={{ width: 22, borderTop: `2px ${kind === 'unprotected' ? 'dashed' : 'solid'} ${EDGE_COLORS[kind]}`, flexShrink: 0 }} />
}

function NodeCell({ node, label, compact = false }: { node?: TrafficNode; label: string; compact?: boolean }) {
  const { icon, iconImg } = nodeIcon(node ?? { kind: 'identity' })
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
      <KindIcon icon={icon} iconImg={iconImg} size={16} />
      <Tooltip title={node?.namespace ? `${node.namespace}/${label}` : label}>
        <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>{label}</Typography>
      </Tooltip>
      {node?.namespace && !compact && <Typography variant="caption" sx={{ color: 'text.secondary' }} noWrap>{node.namespace}</Typography>}
    </Box>
  )
}

/** Who talks to whom in the cluster, from Hubble's latest flows, and which network policy covers it. */
export function TrafficView({ clusterId, namespace, refreshTick = 0, canManage = false }: { clusterId: string; namespace: string; refreshTick?: number; canManage?: boolean }) {
  const t = useTranslations('kubernetes.traffic')
  const locale = useLocale()
  const pager = usePaginationLabels()
  const [mode, setModeState] = useState<Mode>(storedMode)
  const [kinds, setKinds] = useState<Set<TrafficEdgeKind>>(() => new Set(FILTERED_KINDS))
  const [system, setSystem] = useState(false)
  const [search, setSearch] = useState('')
  const [folded, setFolded] = useState<Set<string>>(() => new Set())
  const [selection, setSelection] = useState<Selection | null>(null)
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[1])
  // The last answer and the query it answers: loading while it answers another one.
  const [loaded, setLoaded] = useState<{ key: string; report: TrafficReport | null; error: string | null } | null>(null)
  const [window, setWindow] = useState<IstioWindow>('15m')
  // Bumped when a policy is applied: the traffic and its coverage are read again.
  const [appliedTick, setAppliedTick] = useState(0)
  const queryKey = `${namespace}/${window}/${refreshTick}/${appliedTick}`

  useEffect(() => {
    const ac = new AbortController()
    const key = `${namespace}/${window}/${refreshTick}/${appliedTick}`
    const params = new URLSearchParams({ window })
    if (namespace) params.set('namespace', namespace)
    const q = `?${params}`
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/traffic${q}`, { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        setLoaded(res.ok ? { key, report: body, error: null } : { key, report: null, error: body?.error ?? 'unreachable' })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ key, report: null, error: 'unreachable' }) })
    return () => ac.abort()
  }, [clusterId, namespace, window, refreshTick, appliedTick])

  const setMode = (m: Mode) => {
    setModeState(m)
    try { globalThis.localStorage?.setItem(MODE_KEY, m) } catch { /* the choice just is not kept */ }
  }
  const toggleKind = (k: TrafficEdgeKind) => {
    setKinds(prev => {
      const next = new Set(prev)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
    setPage(0)
  }
  const onFold = useCallback((ns: string) => {
    setFolded(prev => {
      const next = new Set(prev)
      if (next.has(ns)) next.delete(ns)
      else next.add(ns)
      return next
    })
  }, [])

  const loading = loaded?.key !== queryKey
  const report = loaded?.report ?? null
  const error = loaded?.error ?? null
  const shown = useMemo(() => (report ? filterTraffic(report, { system, kinds, search }) : { nodes: [], edges: [] }), [report, system, kinds, search])
  const view = useMemo(() => viewGraph(shown.nodes, shown.edges, mode === 'groups' ? folded : new Set()), [shown, mode, folded])
  const byId = useMemo(() => new Map((report?.nodes ?? []).map(n => [n.id, n])), [report])

  const nodeLabel = useCallback((n: TrafficNode) => {
    if (n.kind === 'world') return t('node.world')
    if (n.kind === 'identity') return (KNOWN_IDENTITIES as readonly string[]).includes(n.name) ? t(`identity.${n.name}`) : n.name
    return n.name
  }, [t])
  const nodeCaption = useCallback((n: TrafficNode) => {
    // In a frame the namespace is its title: the card says the kind only.
    if (n.namespace && mode === 'groups') return n.workloadKind
    if (n.namespace) return [n.workloadKind, n.namespace].filter(Boolean).join(' · ')
    return n.kind === 'world' ? t('node.worldHint') : t('node.identityHint')
  }, [t, mode])
  const labelOf = useCallback((n: TrafficNode | undefined, id: string) => (n ? nodeLabel(n) : id), [nodeLabel])

  const rows = shown.edges
  const visible = rows.slice(page * pageSize, (page + 1) * pageSize)
  const time = (ms?: number) => (ms ? new Date(ms).toLocaleTimeString(locale) : '')
  // What each kind filter would show: the pairs the other filters let through.
  const counts = useMemo(() => {
    const c: Record<TrafficEdgeKind, number> = { allowed: 0, unprotected: 0, blocked: 0, unknown: 0 }
    const all = report ? filterTraffic(report, { system, kinds: new Set(FILTERED_KINDS), search }).edges : []
    for (const e of all) c[e.kind] += 1
    return c
  }, [report, system, search])
  const panelCtx: PanelContext = {
    nodes: byId, edges: report?.edges ?? [], coverage: !!report?.coverage, window: report?.window, labelOf, onSelect: setSelection,
    clusterId, canManage, onApplied: () => setAppliedTick(n => n + 1),
  }
  const hubble = !!report?.sources.includes('hubble')
  const mesh = report?.window !== undefined
  const requests = useMemo(() => (report?.edges ?? []).reduce((n, e) => n + (e.mesh?.requests ?? 0), 0), [report])
  // With the side panel open the list keeps its essential columns.
  const full = !selection
  const hubbleNote = report?.since ? t('footnote', { since: time(report.since), until: time(report.until) }) : t('footnoteNoTime')
  const footnote = [hubble ? hubbleNote : null, report?.window ? t('footnoteIstio', { window: t(`window.${report.window}`) }) : null].filter(Boolean).join(' ')
  const merged = selection?.type === 'edge' ? view.edges.find(e => e.id === selection.id)?.pairs : undefined

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.25, flex: 1, minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexShrink: 0 }}>
        <i className={TRAFFIC_ICON} style={{ fontSize: 20 }} />
        <Typography variant="h6" sx={{ fontSize: '1rem' }}>{t('title')}</Typography>
        {report && hubble && <Chip size="small" variant="outlined" label={t('flowCount', { count: report.flows })} />}
        {report && !hubble && <Chip size="small" variant="outlined" label={t('requestCount', { count: requests })} />}
        {loading && <K8sSpinner size={16} />}
        <Typography variant="body2" sx={{ color: 'text.secondary', ml: 1, whiteSpace: 'nowrap' }}>{t('flowsLabel')}</Typography>
        {FILTERED_KINDS.map(k => (
          <Tooltip key={k} title={t(`kind.${k}`)}>
            <FormControlLabel
              sx={{ mr: 0, ml: -0.5, whiteSpace: 'nowrap' }}
              control={<Checkbox size="small" checked={kinds.has(k)} onChange={() => toggleKind(k)} slotProps={{ input: { 'aria-label': t(`kind.${k}`) } }} />}
              label={(
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                  <Swatch kind={k} />
                  <Typography variant="body2">{t(`kindShort.${k}`)}</Typography>
                  {report && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{counts[k]}</Typography>}
                </Box>
              )}
            />
          </Tooltip>
        ))}
        {report && !report.coverage && (
          <Tooltip title={t('kind.unknown')}><Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}><Swatch kind="unknown" /><Typography variant="body2">{t('kindShort.unknown')}</Typography></Box></Tooltip>
        )}
        <Box sx={{ flex: 1 }} />
        <ToggleButtonGroup size="small" exclusive value={mode} onChange={(_, v) => v && setMode(v)} sx={{ '& .MuiToggleButton-root': CONTROL_SX }}>
          {MODES.map(m => (
            <ToggleButton key={m.mode} value={m.mode} aria-label={t(`mode.${m.mode}`)}>
              <Tooltip title={t(`mode.${m.mode}`)}><i className={m.icon} /></Tooltip>
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        <TextField
          size="small"
          value={search}
          onChange={e => { setSearch(e.target.value); setPage(0) }}
          placeholder={t('search')}
          sx={{ width: 180, flexShrink: 0 }}
          slotProps={{
            input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" /></InputAdornment> },
            htmlInput: { 'aria-label': t('search') },
          }}
        />
      </Box>

      {error && <Alert severity="error">{t(`error.${readErrorKey(error)}`)}</Alert>}
      {report?.failed?.map(f => <Alert key={f} severity="warning">{t(`failed.${f}`)}</Alert>)}
      {report && !report.coverage && <Alert severity="info">{t('coverageUnknown')}</Alert>}
      {report?.truncated && <Alert severity="info">{t('truncated')}</Alert>}
      {report && rows.length === 0 && <Typography sx={{ color: 'text.secondary' }}>{t(report.edges.length ? 'emptyFiltered' : 'empty')}</Typography>}

      {report && rows.length > 0 && (
        <Box sx={{ display: 'flex', gap: 1.5, flex: 1, minHeight: 0 }}>
          {mode !== 'list' && (
            <Box sx={{ position: 'relative', flex: 1, minWidth: 0, minHeight: 420, border: '1px solid', borderColor: 'divider', borderRadius: 1, overflow: 'hidden' }}>
              <TrafficGraph
                nodes={view.nodes}
                edges={view.edges}
                rendering={mode}
                coverage={report.coverage}
                labelOf={nodeLabel}
                captionOf={nodeCaption}
                selection={selection}
                onSelect={setSelection}
                onFold={onFold}
              />
            </Box>
          )}
          {mode === 'list' && (
            <Box sx={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
              <Table size="small" sx={{ tableLayout: 'fixed', '& td': CELL_SX }}>
                <TableHead>
                  <TableRow>
                    <TableCell sx={{ width: 36 }} />
                    <TableCell>{t('col.source')}</TableCell>
                    <TableCell sx={{ width: 28 }} />
                    <TableCell>{t('col.destination')}</TableCell>
                    {full && <TableCell sx={{ width: '15%' }}>{t('col.ports')}</TableCell>}
                    {(full ? hubble : !mesh) && <TableCell align="right" sx={{ width: 80 }}>{t('col.flows')}</TableCell>}
                    {full && hubble && <TableCell align="right" sx={{ width: 90 }}>{t('col.dropped')}</TableCell>}
                    {mesh && <TableCell align="right" sx={{ width: 90 }}>{t('col.requests')}</TableCell>}
                    {mesh && <TableCell sx={{ width: 36 }} />}
                    {full && hubble && <TableCell align="right" sx={{ width: 100 }}>{t('col.lastSeen')}</TableCell>}
                  </TableRow>
                </TableHead>
                <TableBody>
                  {visible.map(e => (
                    <TableRow key={e.id} hover selected={selection?.type === 'edge' && selection.id === e.id} onClick={() => setSelection({ type: 'edge', id: e.id })} sx={{ cursor: 'pointer' }}>
                      <TableCell>
                        <Tooltip title={t(`kind.${e.kind}`)}><i className={STATUS_LOOK[e.kind].icon} style={{ fontSize: 16, color: EDGE_COLORS[e.kind] }} /></Tooltip>
                      </TableCell>
                      <TableCell><NodeCell node={byId.get(e.source)} label={labelOf(byId.get(e.source), e.source)} compact={!!selection} /></TableCell>
                      <TableCell sx={{ px: 0, color: EDGE_COLORS[e.kind] }}><i className="ri-arrow-right-line" /></TableCell>
                      <TableCell><NodeCell node={byId.get(e.target)} label={labelOf(byId.get(e.target), e.target)} compact={!!selection} /></TableCell>
                      {full && <TableCell><Tooltip title={portsLabel(e, 20)}><span>{portsLabel(e)}</span></Tooltip></TableCell>}
                      {(full ? hubble : !mesh) && <TableCell align="right">{e.flows.toLocaleString(locale)}</TableCell>}
                      {full && hubble && <TableCell align="right" sx={{ color: e.dropped ? EDGE_COLORS.blocked : undefined, fontWeight: e.dropped ? 600 : undefined }}>{e.dropped.toLocaleString(locale)}</TableCell>}
                      {mesh && <TableCell align="right">{e.mesh ? (e.mesh.requests || e.mesh.connections).toLocaleString(locale) : ''}</TableCell>}
                      {mesh && <TableCell>{e.mesh && <MtlsMark mesh={e.mesh} />}</TableCell>}
                      {full && hubble && <TableCell align="right">{e.lastSeen ? time(e.lastSeen) : ''}</TableCell>}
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
          {selection && <TrafficPanel selection={selection} mergedPairs={merged} ctx={panelCtx} />}
        </Box>
      )}

      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
        {report && (
          <Typography variant="caption" sx={{ color: 'text.secondary', flex: 1, minWidth: 0 }}>
            {footnote}
          </Typography>
        )}
        {mesh && (
          <Tooltip title={t('windowHint')}>
            <Select
              size="small"
              value={window}
              onChange={e => setWindow(e.target.value as IstioWindow)}
              sx={{ minWidth: 92, ...SMALL_SELECT_SX }}
              inputProps={{ 'aria-label': t('windowLabel') }}
            >
              {ISTIO_WINDOWS.map(w => <MenuItem key={w} value={w}>{t(`window.${w}`)}</MenuItem>)}
            </Select>
          </Tooltip>
        )}
        <FormControlLabel
          sx={{ mr: 0, ml: mesh ? 0 : 'auto', whiteSpace: 'nowrap' }}
          control={<Switch size="small" checked={system} onChange={e => { setSystem(e.target.checked); setPage(0) }} />}
          label={<Typography variant="body2">{t('system')}</Typography>}
        />
      </Box>
    </Box>
  )
}
