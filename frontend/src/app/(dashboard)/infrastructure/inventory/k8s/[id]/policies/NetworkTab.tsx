'use client'
import { useMemo, useState } from 'react'
import {
  Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Drawer, IconButton, InputAdornment, Table, TableBody, TableCell,
  TableHead, TablePagination, TableRow, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from '@mui/material'
import { alpha, useTheme } from '@mui/material/styles'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { NamespaceRow, NetworkView, PolicyRow } from '@/lib/k8s/network/view'
import { explainCell, type Cell } from '@/lib/k8s/network/matrix'
import type { ResourceListItem } from '@/lib/k8s/types'
import { isProtectedNamespace } from '@/lib/k8s/namespaces/spec'
import { usePaginationLabels } from '../usePaginationLabels'
import { sidePanelSlots } from '../sidePanel'
import { NetworkMatrix } from './NetworkMatrix'
import { NetworkRuleDialog } from './NetworkRuleDialog'
import { CELL_ICON, appsText, driftColor, stateColor, writeErrorKey } from './networkUi'
import { PAGE_SIZES } from './policiesUi'

const ROW_SX = { '& td, & th': { py: 0.5, height: 36, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } } as const
const CHIP_SX = { height: 22 } as const
/** The actions of a policy (YAML, remove): two icon buttons, never cut to an ellipsis. */
const ACTIONS_SX = { width: 96, px: 1, overflow: 'visible', textOverflow: 'clip' } as const

/**
 * Inbound traffic, namespace by namespace, from the policies alone (no
 * Kyverno needed): whether a namespace filters it, its project's isolation and
 * its drift, the share of its applications a policy protects, its policies and
 * who wrote them; and the matrix of which namespace reaches which. Whoever
 * writes in a namespace (the cluster's administrator, the project's owners)
 * adds and removes the common rules there; the others read.
 */
export function NetworkTab({ clusterId, namespace, info, onChanged, onOpenResource }: {
  clusterId: string
  namespace: string
  info: NetworkView
  onChanged: () => void
  onOpenResource?: (kind: string, item: ResourceListItem) => void
}) {
  const t = useTranslations('kubernetes.policies.network')
  const pager = usePaginationLabels()
  const [mode, setMode] = useState<'namespaces' | 'matrix'>('namespaces')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0])
  // The namespace whose drawer is open, and the source a matrix cell was picked from.
  const [open, setOpen] = useState<{ name: string; from?: string } | null>(null)

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase()
    return info.namespaces.filter(n => (!namespace || n.name === namespace) && (!q || n.name.includes(q) || (n.project?.name ?? '').includes(q)))
  }, [info.namespaces, namespace, search])
  const visible = rows.slice(page * pageSize, (page + 1) * pageSize)
  const opened = open ? info.namespaces.find(n => n.name === open.name) ?? null : null
  const drifted = info.namespaces.filter(n => n.isolation && n.isolation !== 'ok').length

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }} data-testid='network-tab'>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <ToggleButtonGroup size='small' exclusive value={mode} onChange={(_, v: 'namespaces' | 'matrix' | null) => { if (v) setMode(v) }}>
          <ToggleButton value='namespaces' sx={{ py: 0.25, px: 1.25, textTransform: 'none' }}>{t('mode.namespaces')}</ToggleButton>
          <ToggleButton value='matrix' sx={{ py: 0.25, px: 1.25, textTransform: 'none' }}>{t('mode.matrix')}</ToggleButton>
        </ToggleButtonGroup>
        <Box sx={{ flex: 1 }} />
        {mode === 'namespaces' && (
          <TextField
            size='small' value={search} onChange={e => { setSearch(e.target.value); setPage(0) }} placeholder={t('search')} sx={{ width: 260 }}
            slotProps={{ input: { startAdornment: <InputAdornment position='start'><i className='ri-search-line' /></InputAdornment> }, htmlInput: { 'aria-label': t('search') } }}
          />
        )}
      </Box>
      <Typography variant='caption' sx={{ color: 'text.secondary' }}>
        {t('intro', { system: info.system.namespaces.join(', ') })}{' '}{info.guardedByKyverno ? t('guard.kyverno') : t('guard.none')}
      </Typography>
      {info.truncated && <Alert severity='warning'>{t('truncated')}</Alert>}
      {drifted > 0 && <Alert severity='warning'>{t('driftSummary', { count: drifted })}</Alert>}

      {mode === 'matrix' && <NetworkMatrix namespaces={info.namespaces} policies={info.isolating} onOpen={(name, from) => setOpen({ name, from })} />}

      {mode === 'namespaces' && rows.length === 0 && <Typography sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>}
      {mode === 'namespaces' && rows.length > 0 && (
        <>
          <Table size='small' sx={{ tableLayout: 'fixed', ...ROW_SX }}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: '22%' }}>{t('col.namespace')}</TableCell>
                <TableCell sx={{ width: '13%' }}>{t('col.project')}</TableCell>
                <TableCell sx={{ width: '14%' }}>{t('col.inbound')}</TableCell>
                <TableCell sx={{ width: '18%' }}>{t('col.isolation')}</TableCell>
                <TableCell sx={{ width: '20%' }}>
                  <Tooltip title={t('col.appsHelp')}><span>{t('col.apps')}</span></Tooltip>
                </TableCell>
                <TableCell>{t('col.policies')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {visible.map(n => (
                <TableRow key={n.name} hover sx={{ cursor: 'pointer' }} onClick={() => setOpen({ name: n.name })} data-testid={`network-row-${n.name}`}>
                  <TableCell sx={{ fontWeight: 600 }}><Tooltip title={n.name}><span>{n.name}</span></Tooltip></TableCell>
                  <TableCell>{n.project?.name ?? '-'}</TableCell>
                  <TableCell><Chip size='small' variant='outlined' color={stateColor(n.state)} label={t(`state.${n.state}`)} sx={CHIP_SX} /></TableCell>
                  <TableCell><IsolationChip row={n} /></TableCell>
                  <TableCell>{appsText(n.apps)}</TableCell>
                  <TableCell>{n.policies.length}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <TablePagination
            {...pager} component='div' count={rows.length} page={page} onPageChange={(_, p) => setPage(p)}
            rowsPerPage={pageSize} rowsPerPageOptions={PAGE_SIZES} onRowsPerPageChange={e => { setPageSize(Number(e.target.value)); setPage(0) }}
          />
        </>
      )}

      <NamespaceDrawer
        clusterId={clusterId} row={opened} from={open?.from} info={info} onClose={() => setOpen(null)} onChanged={onChanged} onOpenResource={onOpenResource}
      />
    </Box>
  )
}

/** The project's isolation in a namespace: on and as written, drifted, or a dash. */
function IsolationChip({ row }: { row: NamespaceRow }) {
  const t = useTranslations('kubernetes.policies.network')
  if (!row.isolation) return <>{row.project ? t('isolation.off') : '-'}</>
  return <Chip size='small' variant='outlined' color={driftColor(row.isolation)} label={t(`isolation.${row.isolation}`)} sx={CHIP_SX} />
}

const ORIGIN_COLOR = { isolation: 'success', proxcenter: 'primary', external: 'default', cilium: 'info' } as const

/** The colour of a verdict, as the matrix draws its cell (never orange: kept for the pointer). */
const REASON_TONE: Record<Cell, 'success' | 'error' | 'info' | null> = { allowed: 'success', denied: 'error', partial: 'info', unfiltered: null, unknown: null }

/** One policy of a reason, on its own line. */
function ReasonLine({ icon, text }: { icon: string; text: string }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, pl: 0.5 }}>
      <i className={icon} aria-hidden style={{ fontSize: 14, lineHeight: 1 }} />
      <Typography variant='body2' sx={{ fontFamily: 'monospace', fontSize: '0.8rem', wordBreak: 'break-all' }}>{text}</Typography>
    </Box>
  )
}

/**
 * Why the source reaches the destination or not: the verdict of the matrix
 * cell, in its colour and sign, then the policies filtering the way in and
 * those letting the source through, one per line.
 */
function CellReasonBox({ from, to, info }: { from: string; to: string; info: NetworkView }) {
  const t = useTranslations('kubernetes.policies.network')
  const tm = useTranslations('kubernetes.policies.network.matrix')
  const theme = useTheme()
  const src = info.namespaces.find(n => n.name === from) ?? { name: from, labels: {} }
  const r = explainCell(src, to, info.isolating)
  const tone = REASON_TONE[r.cell]
  const main = tone ? theme.palette[tone].main : theme.palette.text.secondary
  return (
    <Box
      data-testid='cell-reason' data-tone={tone ?? 'neutral'}
      sx={{ borderLeft: 4, borderColor: main, bgcolor: alpha(main, 0.1), borderRadius: 1, p: 1.5, display: 'flex', flexDirection: 'column', gap: 1 }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className={CELL_ICON[r.cell] ?? 'ri-door-open-line'} aria-hidden style={{ fontSize: 20, lineHeight: 1, color: main }} />
        <Typography variant='subtitle2' sx={{ flex: 1 }}>{t('reason.title', { from })}</Typography>
        <Chip size='small' variant='outlined' color={tone ?? 'default'} label={tm(`cell.${r.cell}`)} sx={CHIP_SX} />
      </Box>
      {r.filtering.length === 0 && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('reason.unfiltered')}</Typography>}
      {r.filtering.length > 0 && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
          <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('reason.filtering')}</Typography>
          {r.filtering.map(p => <ReasonLine key={p} icon='ri-shield-line' text={p} />)}
        </Box>
      )}
      {r.filtering.length > 0 && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
          <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('reason.allowing')}</Typography>
          {r.allowing.length === 0 && <ReasonLine icon='ri-close-line' text={t('reason.noneAllows')} />}
          {r.allowing.map(a => <ReasonLine key={a.policy} icon={a.whole ? 'ri-check-line' : 'ri-subtract-line'} text={a.whole ? a.policy : `${a.policy} ${t('reason.partly')}`} />)}
        </Box>
      )}
    </Box>
  )
}

/** One namespace: its policies, the project's isolation with a way to write it again, the rules to add and remove. */
function NamespaceDrawer({ clusterId, row, from, info, onClose, onChanged, onOpenResource }: {
  clusterId: string
  row: NamespaceRow | null
  /** Opened from a matrix cell: the source whose way in is explained. */
  from?: string
  info: NetworkView
  onClose: () => void
  onChanged: () => void
  onOpenResource?: (kind: string, item: ResourceListItem) => void
}) {
  const t = useTranslations('kubernetes.policies.network')
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<PolicyRow | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const editable = !!row && info.editable.includes(row.name)
  const canReapply = !!row?.project && info.reapply.includes(row.project.id)

  const call = async (url: string, method: 'POST' | 'DELETE', body?: unknown): Promise<boolean> => {
    setBusy(true)
    setError(null)
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }).catch(() => null)
    const answer = await res?.json().catch(() => null)
    setBusy(false)
    if (res?.ok) { onChanged(); return true }
    setError(t(`writeError.${writeErrorKey(answer?.error)}`))
    return false
  }
  const base = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}`
  const spinnerOr = (icon: string, size: number) => (busy ? <K8sSpinner size={size} /> : <i className={icon} />)
  const reapplyButton = row?.project ? (
    <Button
      size='small' color='inherit' disabled={busy} startIcon={spinnerOr('ri-refresh-line', 12)}
      onClick={() => { void call(`${base}/projects/${encodeURIComponent(row.project!.id)}/isolation`, 'POST') }}
    >{t('reapply')}</Button>
  ) : null

  return (
    <Drawer anchor='right' open={!!row} onClose={onClose} slotProps={sidePanelSlots(640)}>
      {row && (
        <Box sx={{ p: 2, display: 'flex', flexDirection: 'column', gap: 1.5 }} data-testid='network-drawer'>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-stack-line' style={{ fontSize: 18 }} />
            <Typography variant='h6' sx={{ fontSize: '1rem', flex: 1 }} noWrap>{row.name}</Typography>
            <IconButton size='small' aria-label={t('close')} onClick={onClose}><i className='ri-close-line' /></IconButton>
          </Box>
          <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
            <Chip size='small' variant='outlined' color={stateColor(row.state)} label={t(`state.${row.state}`)} sx={CHIP_SX} />
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>
              {[row.project ? t('inProject', { project: row.project.name }) : null, t('apps', { text: appsText(row.apps) })].filter(Boolean).join(' · ')}
            </Typography>
          </Box>
          {row.isolation && row.isolation !== 'ok' && (
            <Alert severity='warning' action={canReapply && row.isolation !== 'foreign' ? reapplyButton : undefined}>
              {t(`drift.${row.isolation}`)}
            </Alert>
          )}
          {row.isolation === 'ok' && <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('isolationActive', { system: info.system.namespaces.join(', ') })}</Typography>}
          {from && <CellReasonBox from={from} to={row.name} info={info} />}
          {error && <Alert severity='error' onClose={() => setError(null)}>{error}</Alert>}

          <Box sx={{ display: 'flex', alignItems: 'center' }}>
            <Typography variant='subtitle2' sx={{ flex: 1 }}>{t('policies')}</Typography>
            {editable && <Button size='small' variant='outlined' startIcon={<i className='ri-add-line' />} onClick={() => setAdding(true)}>{t('add')}</Button>}
          </Box>
          {!editable && (
            <Typography variant='caption' sx={{ color: 'text.secondary' }} data-testid='not-editable'>
              {t(isProtectedNamespace(row.name) ? 'notEditable.protected' : 'notEditable.rights')}
            </Typography>
          )}
          {row.policies.length === 0 && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('noPolicy')}</Typography>}
          {row.policies.length > 0 && (
            <Table size='small' sx={{ tableLayout: 'fixed', ...ROW_SX }}>
              <TableBody>
                {row.policies.map(p => (
                  <TableRow key={`${p.kind}/${p.name}`}>
                    <TableCell sx={{ width: '42%' }}><Tooltip title={`${p.kind} ${p.name}`}><span>{p.name}</span></Tooltip></TableCell>
                    <TableCell sx={{ width: '30%' }}><Chip size='small' variant='outlined' color={ORIGIN_COLOR[p.origin]} label={t(`origin.${p.origin}`)} sx={CHIP_SX} /></TableCell>
                    <TableCell>{[p.ingress ? t('direction.ingress') : null, p.egress ? t('direction.egress') : null].filter(Boolean).join(' · ')}</TableCell>
                    <TableCell sx={ACTIONS_SX} data-testid={`policy-actions-${p.name}`}>
                      <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 0.5 }}>
                      {p.kind === 'NetworkPolicy' && onOpenResource && (
                        <Tooltip title={t('openYaml')}>
                          <IconButton size='small' aria-label={`${t('openYaml')} ${p.name}`} onClick={() => {
                            onClose()
                            onOpenResource('networkpolicy', { kind: 'networkpolicy', name: p.name, namespace: row.name, uid: '', createdAt: '', summary: {} } as unknown as ResourceListItem)
                          }}><i className='ri-file-code-line' style={{ fontSize: 16 }} /></IconButton>
                        </Tooltip>
                      )}
                      {editable && p.removable && (
                        <Tooltip title={t('remove')}>
                          <IconButton size='small' aria-label={`${t('remove')} ${p.name}`} onClick={() => setRemoving(p)}><i className='ri-delete-bin-line' style={{ fontSize: 16 }} /></IconButton>
                        </Tooltip>
                      )}
                      </Box>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Box>
      )}
      {adding && row && (
        <NetworkRuleDialog
          clusterId={clusterId} namespace={row.name} inProject={!!row.project} hasIngress={info.system.ingress.length > 0}
          isolated={!!row.project?.isolation && row.isolation === 'ok'}
          onClose={() => setAdding(false)} onSaved={() => { setAdding(false); onChanged() }}
        />
      )}
      {removing && row && (
        <Dialog open onClose={busy ? undefined : () => setRemoving(null)} maxWidth='xs' fullWidth>
          <DialogTitle>{t('removeTitle')}</DialogTitle>
          <DialogContent>
            <Typography variant='body2'>{t('removeBody', { name: removing.name, namespace: row.name })}</Typography>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setRemoving(null)} disabled={busy}>{t('cancel')}</Button>
            <Button
              variant='contained' color='error' disabled={busy} startIcon={spinnerOr('ri-delete-bin-line', 14)}
              onClick={() => { void call(`${base}/policies/network`, 'DELETE', { namespace: row.name, name: removing.name }).then(ok => { if (ok) setRemoving(null) }) }}
            >{t('remove')}</Button>
          </DialogActions>
        </Dialog>
      )}
    </Drawer>
  )
}
