'use client'
import { useCallback, useEffect, useState } from 'react'
import {
  Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Tab, Table, TableBody, TableCell,
  TableHead, TablePagination, TableRow, Tabs, Tooltip, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import K8sLoading from '@/components/k8s/K8sLoading'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import { clientLabel } from '@/lib/k8s/relay/clientLabel'
import type { RelaySession, RelayStreamRecord } from '@/lib/k8s/relay/sessions'
import { usePaginationLabels } from '../usePaginationLabels'

export const RELAY_SESSIONS_ICON = 'ri-terminal-window-line'
const PAGE_SIZES = [10, 25, 50]
/** The live sessions are read again this often while the view is open. */
const REFRESH_MS = 15_000

interface SessionsBody { enabled: boolean; retentionDays: number; total: number; sessions: RelaySession[] }

/** One line per session: the first open streams as chips, the others behind a "+n". */
const STREAMS_SHOWN = 2
/** Muted text in a cell, at the cell's own size. */
const MUTED = { color: 'text.secondary' } as const
const ONE_LINE = { whiteSpace: 'nowrap' } as const
/** A cell holding a chip or a button: no vertical padding, so its row keeps the height of a row of text. */
const FLUSH = { ...ONE_LINE, py: 0 } as const

const KINDS = ['exec', 'attach', 'portforward', 'watch', 'logs', 'stream']
const STREAM_ICON: Record<string, string> = {
  exec: 'ri-terminal-box-line', attach: 'ri-terminal-box-line', portforward: 'ri-arrow-left-right-line', watch: 'ri-eye-line', logs: 'ri-file-list-3-line',
}

function StreamChip({ s, now }: Readonly<{ s: RelayStreamRecord; now: number }>) {
  const t = useTranslations('kubernetes.relaySessions')
  const target = [s.namespace, s.name || s.resource].filter(Boolean).join('/')
  const kind = t(`kind.${KINDS.includes(s.kind) ? s.kind : 'stream'}`)
  return (
    <Tooltip title={`${kind} ${target} · ${t('since', { age: relativeAge(s.startedAt, now) })}`}>
      <Chip
        size='small' variant='outlined' color='success'
        icon={<i className={STREAM_ICON[s.kind] ?? 'ri-pulse-line'} style={{ fontSize: 14 }} />}
        label={`${kind} · ${relativeAge(s.startedAt, now)}`}
        sx={{ height: 22, fontSize: '0.75rem' }}
      />
    </Tooltip>
  )
}

/**
 * The sessions of a cluster's kubectl relay, for its administrators: who
 * holds a token, from where and with which client, what it keeps open right
 * now (a terminal, a port-forward, a watch), and the sessions that ended.
 * A live one can be ended at once.
 */
export function RelaySessionsView({ clusterId }: Readonly<{ clusterId: string }>) {
  const t = useTranslations('kubernetes.relaySessions')
  const locale = useLocale()
  const pager = usePaginationLabels()
  const [state, setState] = useState<'active' | 'past'>('active')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(25)
  const [body, setBody] = useState<SessionsBody | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [ending, setEnding] = useState<RelaySession | null>(null)
  const [busy, setBusy] = useState(false)
  const base = `/api/v1/k8s/clusters/${clusterId}/relay`
  const when = (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })

  useEffect(() => {
    let cancelled = false
    fetch(`${base}/sessions?state=${state}&page=${page}&pageSize=${pageSize}`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: SessionsBody) => { if (!cancelled) { setBody(d); setError(null); setNow(Date.now()) } })
      .catch(() => { if (!cancelled) setError(t('error.load')) })
    return () => { cancelled = true }
  }, [base, state, page, pageSize, tick, t])

  // The live sessions move: read again while the view is open.
  useEffect(() => {
    if (state !== 'active') return undefined
    const timer = setInterval(() => setTick(n => n + 1), REFRESH_MS)
    return () => clearInterval(timer)
  }, [state])

  const reload = useCallback(() => setTick(n => n + 1), [])

  const end = async () => {
    if (!ending) return
    setBusy(true)
    const res = await fetch(`${base}/sessions/${encodeURIComponent(ending.id)}`, { method: 'DELETE' }).catch(() => null)
    setBusy(false)
    setEnding(null)
    if (!res?.ok) { setError(t('error.end')); return }
    reload()
  }

  const pick = (s: 'active' | 'past') => { setState(s); setPage(0); setBody(null) }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }} data-testid='relay-sessions'>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <i className={RELAY_SESSIONS_ICON} style={{ fontSize: 20 }} />
        <Typography variant='h6' sx={{ fontSize: '1rem' }}>{t('title')}</Typography>
        {body && <Chip size='small' label={body.total} />}
        <Box sx={{ flex: 1 }} />
        <Tooltip title={t('refresh')}>
          <IconButton size='small' onClick={reload} aria-label={t('refresh')}><i className='ri-refresh-line' /></IconButton>
        </Tooltip>
      </Box>
      <Tabs value={state} onChange={(_, v: 'active' | 'past') => pick(v)} sx={{ minHeight: 36 }}>
        <Tab value='active' label={t('tab.active')} sx={{ minHeight: 36, textTransform: 'none' }} />
        <Tab value='past' label={t('tab.past')} sx={{ minHeight: 36, textTransform: 'none' }} />
      </Tabs>

      {error && <Alert severity='error' onClose={() => setError(null)}>{error}</Alert>}
      {body && !body.enabled && <Alert severity='info'>{t('off')}</Alert>}
      {!body && !error && <K8sLoading minHeight={200} />}
      {body && body.sessions.length === 0 && (
        <Typography sx={{ color: 'text.secondary', py: 2 }}>{state === 'active' ? t('emptyActive') : t('emptyPast', { days: body.retentionDays })}</Typography>
      )}

      {body && body.sessions.length > 0 && (
        <>
          <Table size='small'>
            <TableHead>
              <TableRow>
                <TableCell>{t('col.user')}</TableCell>
                <TableCell>{t('col.client')}</TableCell>
                <TableCell>{t('col.address')}</TableCell>
                <TableCell>{t('col.issued')}</TableCell>
                <TableCell>{state === 'active' ? t('col.lastActivity') : t('col.ended')}</TableCell>
                <TableCell align='right'>{t('col.calls')}</TableCell>
                {state === 'active' && <TableCell>{t('col.open')}</TableCell>}
                {state === 'active' && <TableCell sx={{ width: 48 }} />}
              </TableRow>
            </TableHead>
            <TableBody>
              {body.sessions.map(s => {
                const client = clientLabel(s.client)
                const ended = s.state === 'revoked'
                  ? (s.revokedBy ? t('revokedBy', { who: s.revokedBy }) : t('revoked'))
                  : s.state === 'expired' ? t('expired') : null
                return (
                  <TableRow key={s.id} hover data-testid='relay-session-row'>
                    <TableCell sx={{ ...ONE_LINE, fontWeight: 600 }}>
                      <Tooltip title={s.prefix}><span>{s.userEmail}</span></Tooltip>
                    </TableCell>
                    <TableCell sx={ONE_LINE}>
                      {client ? <Tooltip title={s.client ?? ''}><span>{client}</span></Tooltip> : <Box component='span' sx={MUTED}>{t('noClient')}</Box>}
                    </TableCell>
                    <TableCell sx={{ ...ONE_LINE, fontVariantNumeric: 'tabular-nums' }}>
                      {s.lastIp ?? <Box component='span' sx={MUTED}>-</Box>}
                    </TableCell>
                    <TableCell sx={ONE_LINE}>
                      <Tooltip title={t('validUntil', { date: when(s.expiresAt) })}><span>{when(s.issuedAt)}</span></Tooltip>
                    </TableCell>
                    <TableCell sx={ONE_LINE}>
                      {state === 'active' ? (
                        s.lastCallAt ? <Tooltip title={when(s.lastCallAt)}><span>{t('ago', { age: relativeAge(s.lastCallAt, now) })}</span></Tooltip> : <Box component='span' sx={MUTED}>{t('neverUsed')}</Box>
                      ) : (
                        <Tooltip title={s.revokedReason ?? ''}>
                          <span>{when(s.revokedAt ?? s.expiresAt)} · {ended}</span>
                        </Tooltip>
                      )}
                    </TableCell>
                    <TableCell align='right' sx={{ fontVariantNumeric: 'tabular-nums' }}>{s.calls}</TableCell>
                    {state === 'active' && (
                      <TableCell sx={FLUSH}>
                        {s.streams.length === 0 ? <Box component='span' sx={MUTED}>{t('none')}</Box> : (
                          <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'nowrap', alignItems: 'center' }}>
                            {s.streams.slice(0, STREAMS_SHOWN).map(st => <StreamChip key={st.id} s={st} now={now} />)}
                            {s.streams.length > STREAMS_SHOWN && (
                              <Tooltip title={s.streams.slice(STREAMS_SHOWN).map(st => `${t(`kind.${KINDS.includes(st.kind) ? st.kind : 'stream'}`)} ${[st.namespace, st.name || st.resource].filter(Boolean).join('/')}`).join(' · ')}>
                                <Chip size='small' variant='outlined' label={`+${s.streams.length - STREAMS_SHOWN}`} sx={{ height: 22, fontSize: '0.75rem' }} data-testid='more-streams' />
                              </Tooltip>
                            )}
                          </Box>
                        )}
                      </TableCell>
                    )}
                    {state === 'active' && (
                      <TableCell align='right' sx={FLUSH}>
                        <Tooltip title={t('end')}>
                          <IconButton size='small' aria-label={t('end')} onClick={() => setEnding(s)} sx={{ p: 0.25 }}><i className='ri-forbid-line' style={{ fontSize: 17 }} /></IconButton>
                        </Tooltip>
                      </TableCell>
                    )}
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
          <TablePagination
            {...pager}
            component='div'
            count={body.total}
            page={page}
            onPageChange={(_, p) => setPage(p)}
            rowsPerPage={pageSize}
            rowsPerPageOptions={PAGE_SIZES}
            onRowsPerPageChange={e => { setPageSize(Number(e.target.value)); setPage(0) }}
          />
        </>
      )}

      <Dialog open={!!ending} onClose={busy ? undefined : () => setEnding(null)} maxWidth='xs' fullWidth>
        <DialogTitle>{t('endTitle')}</DialogTitle>
        <DialogContent>
          <Typography variant='body2'>{ending ? t('endText', { user: ending.userEmail, count: ending.streams.length }) : ''}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEnding(null)} disabled={busy}>{t('cancel')}</Button>
          <Button color='error' variant='contained' onClick={() => { void end() }} disabled={busy} startIcon={busy ? <K8sSpinner size={14} /> : undefined}>
            {t('end')}
          </Button>
        </DialogActions>
      </Dialog>

    </Box>
  )
}
