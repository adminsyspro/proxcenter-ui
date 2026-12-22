'use client'
import { useCallback, useEffect, useState } from 'react'
import {
  Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import K8sLoading from '@/components/k8s/K8sLoading'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { relativeTime } from '@/lib/platform/display'
import type { BackupTargetView } from '@/lib/backups/targets'
import type { VeleroBackup, VeleroDetection, VeleroRestore, VeleroSchedule } from '@/lib/k8s/velero/ops'
import type { VeleroSettingsView } from '@/lib/k8s/velero/settings'
import { scheduleLabel } from './etcdUi'
import { VeleroBackupDialog, VeleroInstallDialog, VeleroRestoreDialog, VeleroScheduleDialog, veleroCall } from './VeleroDialogs'

export interface VeleroState extends VeleroDetection {
  settings: VeleroSettingsView | null
  backups: VeleroBackup[] | null
  schedules: VeleroSchedule[] | null
  restores: VeleroRestore[] | null
  namespaces: string[] | null
  canManage: boolean
  /** May choose the storage: the organization-wide right, as the storages are shared. */
  canChooseStorage: boolean
  canRestore: boolean
  canDelete: boolean
}

type Load = { state: 'loading' } | { state: 'error' } | { state: 'ready'; data: VeleroState; now: number }
type Notice = { severity: 'success' | 'error'; text: string }
type Deleting = { kind: 'backup'; name: string } | { kind: 'schedule'; name: string }

const POLL_MS = 5000
const CHIP_SX = { height: 22, fontSize: '0.75rem' } as const
const CELL = { display: 'flex', alignItems: 'center', gap: 0.75 } as const
const ICON = { fontSize: 15, opacity: 0.75 } as const
const RUNNING = new Set(['New', 'InProgress', 'WaitingForPluginOperations', 'WaitingForPluginOperationsPartiallyFailed', 'Finalizing', 'FinalizingPartiallyFailed', 'Deleting'])
const PHASE_COLOR: Record<string, 'success' | 'warning' | 'error' | 'default'> = { Completed: 'success', PartiallyFailed: 'warning', Failed: 'error', FailedValidation: 'error' }

/**
 * The application backups of a cluster, by Velero: installs it on a storage
 * of the organization when it is absent, then lists its schedules, backups
 * and recent restores, with a backup now, a schedule, a restore and a
 * deletion for its managers. A Velero installed elsewhere is left alone.
 */
export function VeleroTab({ clusterId }: { clusterId: string }) {
  const t = useTranslations('kubernetes.velero')
  const tEtcd = useTranslations('kubernetes.etcd')
  const locale = useLocale()
  const base = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/velero`
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [tick, setTick] = useState(0)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [installing, setInstalling] = useState<BackupTargetView | null | false>(false)
  const [backingUp, setBackingUp] = useState(false)
  const [scheduling, setScheduling] = useState<VeleroSchedule | null | false>(false)
  const [restoring, setRestoring] = useState<VeleroBackup | null>(null)
  const [deleting, setDeleting] = useState<Deleting | null>(null)
  const [busy, setBusy] = useState(false)
  const reload = useCallback(() => setTick(n => n + 1), [])

  useEffect(() => {
    const ac = new AbortController()
    fetch(base, { signal: ac.signal, cache: 'no-store' })
      .then(async res => {
        const body = res.ok ? ((await res.json().catch(() => null)) as VeleroState | null) : null
        setLoad(body && typeof body.present === 'string' ? { state: 'ready', data: body, now: Date.now() } : { state: 'error' })
      })
      .catch(() => { if (!ac.signal.aborted) setLoad({ state: 'error' }) })
    return () => ac.abort()
  }, [base, tick])

  const d = load.state === 'ready' ? load.data : null
  const moving = !!d && (d.settings?.status === 'installing' || (d.backups ?? []).some(b => RUNNING.has(b.phase)) || (d.restores ?? []).some(r => RUNNING.has(r.phase)))
  useEffect(() => {
    if (!moving) return
    const id = setInterval(reload, POLL_MS)
    return () => clearInterval(id)
  }, [moving, reload])

  if (load.state === 'loading') return <K8sLoading minHeight={120} />
  if (load.state === 'error' || !d) {
    return <Alert severity='error' action={<Button color='inherit' size='small' onClick={() => { setLoad({ state: 'loading' }); reload() }}>{t('retry')}</Button>}>{t('error.load')}</Alert>
  }

  const when = (iso: string | null) => (iso ? relativeTime(iso, load.now, locale) ?? new Date(iso).toLocaleString(locale) : '')
  const exact = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : '')
  const done = (text: string) => { setNotice({ severity: 'success', text }); reload() }

  const removeIt = async (x: Deleting) => {
    setBusy(true)
    const url = `${base}/${x.kind === 'backup' ? 'backups' : 'schedules'}?name=${encodeURIComponent(x.name)}`
    const r = await veleroCall(url, 'DELETE')
    setBusy(false)
    setDeleting(null)
    setNotice(r.ok ? { severity: 'success', text: t(x.kind === 'backup' ? 'deleteAsked' : 'scheduleDeleted', { name: x.name }) } : { severity: 'error', text: t(`error.${r.error}`) })
    reload()
  }

  const togglePause = async (s: VeleroSchedule) => {
    const r = await veleroCall(`${base}/schedules`, 'PUT', { name: s.name, cron: s.cron, namespaces: s.namespaces, retentionDays: Math.max(1, Math.round((s.ttlHours ?? 720) / 24)), paused: !s.paused })
    setNotice(r.ok ? { severity: 'success', text: t(s.paused ? 'resumed' : 'paused', { name: s.name }) } : { severity: 'error', text: t(`error.${r.error}`) })
    reload()
  }

  const s = d.settings
  const ours = d.present === 'proxcenter'
  const header = (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('intro')}</Typography>
      {ours && d.canManage && (
        <Box sx={{ display: 'flex', gap: 1, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          {d.canChooseStorage && <Button size='small' variant='outlined' startIcon={<i className='ri-database-2-line' />} disabled={s?.status === 'installing'} onClick={() => { setNotice(null); setInstalling(s?.target ?? null) }}>{t('storage')}</Button>}
          <Button size='small' variant='outlined' startIcon={<i className='ri-calendar-schedule-line' />} onClick={() => { setNotice(null); setScheduling(null) }}>{t('newSchedule')}</Button>
          <Button size='small' variant='contained' startIcon={<i className='ri-save-3-line' />} disabled={d.location?.phase !== 'Available'} onClick={() => { setNotice(null); setBackingUp(true) }}>{t('backupNow')}</Button>
        </Box>
      )}
    </Box>
  )

  return (
    <Box component='section' data-testid='velero-tab' sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      {header}
      {notice && <Alert severity={notice.severity} onClose={() => setNotice(null)}>{notice.text}</Alert>}

      {d.present === 'foreign' && <Alert severity='info' data-testid='velero-foreign'>{t('foreign', { version: d.version ?? '' })}</Alert>}

      {s?.status === 'installing' && (
        <Alert severity='info' icon={<K8sSpinner size={18} />} data-testid='velero-installing'>{t('installing', { name: s.target.name })}</Alert>
      )}
      {s?.status === 'failed' && <Alert severity='error' data-testid='velero-failed'>{t('installFailed')} {s.error === 'operation_lost' ? t('error.operation_lost') : s.error}</Alert>}

      {d.present === 'absent' && s?.status !== 'installing' && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, alignItems: 'flex-start' }} data-testid='velero-absent'>
          <Typography variant='body2'>{t('absent')}</Typography>
          {d.canChooseStorage && <Button size='small' variant='contained' startIcon={<i className='ri-download-2-line' />} onClick={() => { setNotice(null); setInstalling(null) }}>{t('installVelero')}</Button>}
        </Box>
      )}

      {ours && (
        <>
          {d.location?.phase !== 'Available' && (
            <Alert severity={d.location ? 'warning' : 'info'} data-testid='velero-location' icon={<i className='ri-database-2-line' style={{ fontSize: 20 }} />}>
              {d.location ? t('locationKo', { name: s?.target.name ?? '', message: d.location.message ?? d.location.phase }) : t('starting')}
            </Alert>
          )}

          <Typography variant='subtitle2'>{t('schedules')}</Typography>
          {(d.schedules ?? []).length === 0 ? <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('noSchedule')}</Typography> : (
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', overflow: 'hidden' }}>
              <Table size='small' sx={{ '& td, & th': { px: 1.25 } }}>
                <TableHead><TableRow>
                  <TableCell>{t('col.name')}</TableCell><TableCell>{t('col.namespaces')}</TableCell><TableCell>{t('col.frequency')}</TableCell>
                  <TableCell>{t('col.retention')}</TableCell><TableCell>{t('col.lastBackup')}</TableCell><TableCell align='right' />
                </TableRow></TableHead>
                <TableBody>
                  {(d.schedules ?? []).map(x => (
                    <TableRow key={x.name} hover data-testid='velero-schedule-row'>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}><Box sx={CELL}><i className='ri-calendar-schedule-line' style={ICON} aria-hidden /><span>{x.name}</span>{x.paused && <Chip size='small' variant='outlined' label={t('pausedChip')} sx={CHIP_SX} />}</Box></TableCell>
                      <TableCell>{x.namespaces.join(', ')}</TableCell>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{scheduleLabel(tEtcd, x.cron)}</TableCell>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{x.ttlHours ? t('days', { n: Math.round(x.ttlHours / 24) }) : ''}</TableCell>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{x.lastBackup ? <Tooltip title={exact(x.lastBackup)}><span>{when(x.lastBackup)}</span></Tooltip> : t('never')}</TableCell>
                      <TableCell align='right' sx={{ whiteSpace: 'nowrap', py: 0 }}>
                        {d.canManage && (
                          <>
                            <Tooltip title={t('edit')}><IconButton size='small' aria-label={t('edit')} onClick={() => setScheduling(x)}><i className='ri-pencil-line' style={{ fontSize: 17 }} /></IconButton></Tooltip>
                            <Tooltip title={x.paused ? t('resume') : t('pause')}><IconButton size='small' aria-label={x.paused ? t('resume') : t('pause')} onClick={() => { void togglePause(x) }}><i className={x.paused ? 'ri-play-line' : 'ri-pause-line'} style={{ fontSize: 17 }} /></IconButton></Tooltip>
                            <Tooltip title={t('delete')}><IconButton size='small' aria-label={t('delete')} onClick={() => setDeleting({ kind: 'schedule', name: x.name })}><i className='ri-delete-bin-line' style={{ fontSize: 17 }} /></IconButton></Tooltip>
                          </>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>
          )}

          <Typography variant='subtitle2'>{t('backups')}</Typography>
          {(d.backups ?? []).length === 0 ? <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('noBackup')}</Typography> : (
            <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', overflow: 'hidden' }}>
              <Table size='small' sx={{ '& td, & th': { px: 1.25 } }}>
                <TableHead><TableRow>
                  <TableCell>{t('col.backup')}</TableCell><TableCell>{t('col.namespaces')}</TableCell><TableCell>{t('col.taken')}</TableCell>
                  <TableCell>{t('col.state')}</TableCell><TableCell>{t('col.expires')}</TableCell><TableCell align='right' />
                </TableRow></TableHead>
                <TableBody>
                  {(d.backups ?? []).map(b => {
                    const running = RUNNING.has(b.phase)
                    // A backup of every namespace (one ProxCenter did not take) names none to restore here.
                    const restorable = (b.phase === 'Completed' || b.phase === 'PartiallyFailed') && b.namespaces.length > 0
                    return (
                      <TableRow key={b.name} hover data-testid='velero-backup-row'>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}><Box sx={CELL}><i className={b.schedule ? 'ri-calendar-schedule-line' : 'ri-save-3-line'} style={ICON} aria-hidden /><span>{b.name}</span></Box></TableCell>
                        <TableCell>{b.namespaces.length ? b.namespaces.join(', ') : t('allNamespaces')}</TableCell>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}>{b.startedAt ? <Tooltip title={exact(b.startedAt)}><span>{when(b.startedAt)}</span></Tooltip> : ''}</TableCell>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}>
                          <Chip
                            size='small' variant='outlined' color={PHASE_COLOR[b.phase] ?? 'default'} sx={CHIP_SX}
                            icon={running ? <K8sSpinner size={12} /> : undefined}
                            label={running && b.itemsTotal ? `${t(`phase.${phaseKey(b.phase)}`)} ${b.itemsDone}/${b.itemsTotal}` : t(`phase.${phaseKey(b.phase)}`)}
                          />
                          {b.errors > 0 && <Typography component='span' variant='caption' color='error' sx={{ ml: 0.75 }}>{t('errorsCount', { n: b.errors })}</Typography>}
                        </TableCell>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}>{b.expiresAt ? <Tooltip title={exact(b.expiresAt)}><span>{exact(b.expiresAt)}</span></Tooltip> : ''}</TableCell>
                        <TableCell align='right' sx={{ whiteSpace: 'nowrap', py: 0 }}>
                          {d.canRestore && (
                            <Tooltip title={restorable ? t('restore') : t('notRestorable')}><span>
                              <IconButton size='small' aria-label={t('restore')} disabled={!restorable} onClick={() => setRestoring(b)}><i className='ri-history-line' style={{ fontSize: 17 }} /></IconButton>
                            </span></Tooltip>
                          )}
                          {d.canDelete && (
                            <Tooltip title={t('delete')}><span>
                              <IconButton size='small' aria-label={t('delete')} disabled={b.phase === 'Deleting'} onClick={() => setDeleting({ kind: 'backup', name: b.name })}><i className='ri-delete-bin-line' style={{ fontSize: 17 }} /></IconButton>
                            </span></Tooltip>
                          )}
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </Box>
          )}

          {(d.restores ?? []).length > 0 && (
            <>
              <Typography variant='subtitle2'>{t('restores')}</Typography>
              <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', overflow: 'hidden' }}>
                <Table size='small' sx={{ '& td, & th': { px: 1.25 } }}>
                  <TableHead><TableRow>
                    <TableCell>{t('col.backup')}</TableCell><TableCell>{t('col.restoredAs')}</TableCell><TableCell>{t('col.taken')}</TableCell><TableCell>{t('col.state')}</TableCell>
                  </TableRow></TableHead>
                  <TableBody>
                    {(d.restores ?? []).slice(0, 10).map(r => (
                      <TableRow key={r.name} data-testid='velero-restore-row'>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}><Box sx={CELL}><i className='ri-history-line' style={ICON} aria-hidden /><span>{r.backup}</span></Box></TableCell>
                        <TableCell>{r.namespaces.map(n => (r.mapping[n] && r.mapping[n] !== n ? `${n} → ${r.mapping[n]}` : n)).join(', ')}</TableCell>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}>{r.startedAt ? <Tooltip title={exact(r.startedAt)}><span>{when(r.startedAt)}</span></Tooltip> : ''}</TableCell>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}>
                          <Chip size='small' variant='outlined' color={PHASE_COLOR[r.phase] ?? 'default'} sx={CHIP_SX} icon={RUNNING.has(r.phase) ? <K8sSpinner size={12} /> : undefined} label={t(`phase.${phaseKey(r.phase)}`)} />
                          {r.errors > 0 && <Typography component='span' variant='caption' color='error' sx={{ ml: 0.75 }}>{t('errorsCount', { n: r.errors })}</Typography>}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Box>
            </>
          )}
        </>
      )}

      {installing !== false && (
        <VeleroInstallDialog base={base} current={installing} onClose={() => setInstalling(false)} onStarted={() => { setInstalling(false); done(t('installStarted')) }} />
      )}
      {backingUp && (
        <VeleroBackupDialog base={base} namespaces={d.namespaces ?? []} onClose={() => setBackingUp(false)} onDone={name => { setBackingUp(false); done(t('backupStarted', { name })) }} />
      )}
      {scheduling !== false && (
        <VeleroScheduleDialog base={base} namespaces={d.namespaces ?? []} schedule={scheduling} onClose={() => setScheduling(false)} onDone={() => { setScheduling(false); done(t('scheduleSaved')) }} />
      )}
      {restoring && (
        <VeleroRestoreDialog base={base} backup={restoring} existing={d.namespaces ?? []} onClose={() => setRestoring(null)} onDone={() => { setRestoring(null); done(t('restoreStarted')) }} />
      )}
      {deleting && (
        <Dialog open onClose={busy ? undefined : () => setDeleting(null)} maxWidth='xs' fullWidth>
          <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-delete-bin-line' style={{ fontSize: 20 }} />
            <Box sx={{ flex: 1 }}>{t(deleting.kind === 'backup' ? 'deleteTitle' : 'deleteScheduleTitle')}</Box>
          </DialogTitle>
          <DialogContent dividers sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 1 }} data-testid='velero-delete'>
            <Typography variant='body2' sx={{ fontWeight: 600 }}>{deleting.name}</Typography>
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t(deleting.kind === 'backup' ? 'deleteWhat' : 'deleteScheduleWhat')}</Typography>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setDeleting(null)} disabled={busy}>{t('cancel')}</Button>
            <Button variant='contained' color='error' disabled={busy} startIcon={busy ? <K8sSpinner size={14} /> : undefined} onClick={() => { void removeIt(deleting) }}>{t('delete')}</Button>
          </DialogActions>
        </Dialog>
      )}
    </Box>
  )
}

const PHASES = new Set(['New', 'InProgress', 'WaitingForPluginOperations', 'Finalizing', 'Completed', 'PartiallyFailed', 'Failed', 'FailedValidation', 'Deleting'])
/** The message key of a Velero phase; the waiting and finalizing variants read as their base phase. */
function phaseKey(phase: string): string {
  if (phase.startsWith('WaitingForPluginOperations')) return 'WaitingForPluginOperations'
  if (phase.startsWith('Finalizing')) return 'Finalizing'
  return PHASES.has(phase) ? phase : 'Unknown'
}
