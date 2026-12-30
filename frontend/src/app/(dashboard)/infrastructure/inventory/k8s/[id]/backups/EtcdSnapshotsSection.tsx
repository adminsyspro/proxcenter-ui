'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, LinearProgress, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography } from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import K8sLoading from '@/components/k8s/K8sLoading'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { EtcdSnapshot } from '@/lib/k8s/server/etcdOps'
import type { EtcdSettingsView } from '@/lib/k8s/etcd/settings'
import type { RebuildNode } from '@/lib/k8s/etcd/rebuild'
import { relativeTime } from '@/lib/platform/display'
import { formatBytes } from '@/lib/k8s/metrics'
import { EtcdSettingsDialog } from './EtcdSettingsDialog'
import { EtcdRestoreDialog } from './EtcdRestoreDialog'
import { EtcdSnapshotDialog } from './EtcdSnapshotDialog'
import { scheduleLabel } from './etcdUi'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { KindIcon } from '../KindIcon'

export interface EtcdState {
  /** The cluster's registered name. */
  name?: string
  supported: boolean
  reason?: 'imported' | 'distro'
  distro: string
  defaults: { scheduleCron: string; retention: number; s3Retention: number }
  schedules: string[]
  canManage: boolean
  canRestore: boolean
  canDelete?: boolean
  settings?: EtcdSettingsView | null
  operation?: { phase: string; running: boolean; progress: number; error: string | null } | null
  busy?: boolean
  firstServer?: string | null
  snapshots?: EtcdSnapshot[] | null
  snapshotsError?: string | null
  /** The cluster did not answer: its S3 copies, read from the bucket itself. */
  s3Snapshots?: EtcdSnapshot[] | null
  s3Error?: string | null
  /** A rebuild onto new nodes: whether the caller may start one, and the VMs it replaces. */
  rebuild?: { allowed: boolean; nodes: RebuildNode[] }
}

type Load = { state: 'loading' } | { state: 'error' } | { state: 'ready'; data: EtcdState; now: number }

const POLL_MS = 5000
const CHIP_SX = { height: 22, fontSize: '0.75rem' } as const
const CELL_ICON_SX = { display: 'flex', alignItems: 'center', gap: 0.75 } as const
/** Where a copy lies: on the server's disk, or in S3. */
const LOCATION_ICON: Record<string, string> = { local: 'ri-hard-drive-3-line', s3: 'ri-cloud-line' }
const NODE_KIND = kindByApiKind('node')

/**
 * The etcd snapshots of a cluster ProxCenter deployed (k3s, RKE2): the
 * settings in force, the snapshots every server recorded, and for its
 * managers a snapshot now, the settings and a restore. Follows an operation
 * under way (settings being applied, a restore) until it ends.
 */
export function EtcdSnapshotsSection({ clusterId, clusterName, refreshTick = 0 }: { clusterId: string; clusterName: string; refreshTick?: number }) {
  const t = useTranslations('kubernetes.etcd')
  const locale = useLocale()
  const base = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/etcd`
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [tick, setTick] = useState(0)
  const [snapshotOpen, setSnapshotOpen] = useState(false)
  // A snapshot started from here: where it goes, and when, to say how it ended.
  const pending = useRef<{ where: 'local' | 's3'; at: number } | null>(null)
  const [notice, setNotice] = useState<{ severity: 'success' | 'error'; text: string } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [restoring, setRestoring] = useState<{ snapshot: EtcdSnapshot; mode: 'in-place' | 'new-nodes' } | null>(null)
  const [deleting, setDeleting] = useState<EtcdSnapshot | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const reload = useCallback(() => setTick(n => n + 1), [])

  useEffect(() => {
    const ac = new AbortController()
    const asked = Date.now()
    fetch(base, { signal: ac.signal, cache: 'no-store' })
      .then(async res => {
        const body = res.ok ? ((await res.json().catch(() => null)) as EtcdState | null) : null
        setLoad(body && typeof body.supported === 'boolean' ? { state: 'ready', data: body, now: Date.now() } : { state: 'error' })
        // The snapshot started here has ended (only a state asked after it started tells).
        const started = pending.current
        const op = body?.operation
        if (started && asked >= started.at && op?.phase === 'etcd-snapshot' && !op.running) {
          pending.current = null
          // A failure shows under the operation's own message.
          if (!op.error) setNotice({ severity: 'success', text: t(started.where === 's3' ? 'snapshotSavedS3' : 'snapshotSaved', { node: body?.firstServer ?? t('snapshotDialog.firstServer') }) })
        }
      })
      .catch(() => { if (!ac.signal.aborted) setLoad({ state: 'error' }) })
    return () => ac.abort()
  }, [base, refreshTick, tick, t])

  const running = load.state === 'ready' && !!load.data.operation?.running
  useEffect(() => {
    if (!running) return
    const id = setInterval(reload, POLL_MS)
    return () => clearInterval(id)
  }, [running, reload])

  const removeSnapshot = async (snap: EtcdSnapshot) => {
    setDeleteBusy(true)
    setNotice(null)
    const res = await fetch(`${base}/snapshot?id=${encodeURIComponent(snap.id)}`, { method: 'DELETE' }).catch(() => null)
    setDeleteBusy(false)
    setDeleting(null)
    setNotice(res?.ok ? { severity: 'success', text: t('deleted') } : { severity: 'error', text: t('error.delete') })
    reload()
  }


  if (load.state === 'loading') return <Section title={t('title')}><K8sLoading minHeight={120} /></Section>
  if (load.state === 'error') return <Section title={t('title')}><Alert severity='error'>{t('error.load')}</Alert></Section>
  const d = load.data
  if (!d.supported) {
    return (
      <Section title={t('title')}>
        <Typography variant='body2' sx={{ color: 'text.secondary' }} data-testid='etcd-unsupported'>{t(`unsupported.${d.reason ?? 'distro'}`, { distro: d.distro })}</Typography>
      </Section>
    )
  }

  const s = d.settings
  const schedule = s ? scheduleLabel(t, s.scheduleCron) : t('defaultSchedule')
  const summary = s
    ? t('summary', { schedule, retention: s.retention, target: s.target ? s.target.name : t('noTarget') })
    : t('summaryDefault')
  const op = d.operation
  // Without the cluster, the S3 copies read from the bucket are what is left: restored onto new nodes only.
  const offline = !d.snapshots && !!d.s3Snapshots
  const rows = d.snapshots ?? d.s3Snapshots ?? null
  const canRebuild = !!d.rebuild?.allowed
  // The cluster does not answer but its S3 copies do: say what is left to do with them.
  const offlineKey = canRebuild ? 'offlineRebuild' : 'offlineList'
  const offlineHint = offline ? ` ${t(offlineKey)}` : ''
  const when = (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })

  return (
    <Section
      title={t('title')}
      aside={<Typography variant='body2' sx={{ color: 'text.secondary' }} data-testid='etcd-summary'>{summary}</Typography>}
      actions={d.canManage && (
        <>
          <Button size='small' variant='outlined' startIcon={<i className='ri-settings-3-line' />} disabled={d.busy} onClick={() => setSettingsOpen(true)}>{t('settings')}</Button>
          <Button size='small' variant='contained' startIcon={<i className='ri-camera-line' />} disabled={d.busy} onClick={() => { setNotice(null); setSnapshotOpen(true) }}>
            {t('takeSnapshot')}
          </Button>
        </>
      )}
    >
      {op?.running && (
        <Alert severity='info' icon={<K8sSpinner size={18} />} data-testid='etcd-operation'>
          <Typography variant='body2'>{t(`operation.${op.phase}`)}</Typography>
          <LinearProgress variant='determinate' value={op.progress} sx={{ mt: 1, width: 320, maxWidth: '100%' }} />
        </Alert>
      )}
      {!op?.running && op?.error && <Alert severity='error' data-testid='etcd-operation-error'>{t(`failed.${op.phase}`)} {op.error}</Alert>}
      {notice && <Alert severity={notice.severity} onClose={() => setNotice(null)}>{notice.text}</Alert>}
      {d.snapshotsError && <Alert severity='warning'>{t('error.list')}{offlineHint}</Alert>}
      {d.s3Error && <Alert severity='warning' data-testid='etcd-s3-error'>{t('error.s3list')}</Alert>}
      {rows?.length === 0 && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>}
      {rows && rows.length > 0 && (
        <Box sx={{ overflowX: 'auto', border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)' }}>
          <Table size='small' data-testid='etcd-snapshots' sx={{ '& td, & th': { px: 1.25 } }}>
            <TableHead>
              <TableRow>
                <TableCell>{t('col.name')}</TableCell>
                <TableCell>{t('col.node')}</TableCell>
                <TableCell>{t('col.date')}</TableCell>
                <TableCell>{t('col.size')}</TableCell>
                <TableCell>{t('col.location')}</TableCell>
                {(d.canRestore || d.canDelete || canRebuild) && <TableCell align='right' />}
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map(snap => {
                const restorable = snap.ready && (snap.location === 's3' ? !!s?.target : snap.node === d.firstServer)
                const why = !snap.ready ? t('notReady') : snap.location === 's3' ? t('noTargetForS3') : t('notOnFirstServer', { node: d.firstServer ?? '' })
                return (
                  <TableRow key={snap.id} hover data-testid='etcd-snapshot-row'>
                    <TableCell title={snap.name} sx={{ whiteSpace: 'nowrap' }}>
                      <Box sx={CELL_ICON_SX}><i className='ri-camera-line' style={{ fontSize: 15, opacity: 0.75 }} aria-hidden /><span>{shortName(snap)}</span></Box>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <Box sx={CELL_ICON_SX}><KindIcon icon={NODE_KIND?.icon ?? 'ri-server-line'} iconImg={NODE_KIND?.iconImg} size={15} /><span>{snap.node}</span></Box>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      {snap.createdAt ? <Tooltip title={when(snap.createdAt)}><span>{relativeTime(snap.createdAt, load.now, locale) ?? when(snap.createdAt)}</span></Tooltip> : ''}
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>{snap.size !== null ? formatBytes(snap.size) : ''}</TableCell>
                    <TableCell>
                      <Chip size='small' variant='outlined' icon={<i className={LOCATION_ICON[snap.location] ?? 'ri-hard-drive-3-line'} style={{ fontSize: 13 }} />} label={t(`location.${snap.location}`)} sx={{ ...CHIP_SX, '& .MuiChip-icon': { ml: 0.75, mr: -0.25 } }} />
                      {snap.error && <Tooltip title={snap.error}><Chip size='small' color='error' variant='outlined' label={t('failedSnapshot')} sx={{ ...CHIP_SX, ml: 0.5 }} /></Tooltip>}
                    </TableCell>
                    {(d.canRestore || d.canDelete || canRebuild) && (
                      <TableCell align='right' sx={{ whiteSpace: 'nowrap', py: 0 }}>
                        {canRebuild && snap.location === 's3' && (
                          <Tooltip title={t('rebuild')}>
                            <span>
                              <IconButton size='small' aria-label={t('rebuild')} disabled={!snap.ready || d.busy} onClick={() => setRestoring({ snapshot: snap, mode: 'new-nodes' })}>
                                <i className='ri-server-line' style={{ fontSize: 17 }} />
                              </IconButton>
                            </span>
                          </Tooltip>
                        )}
                        {d.canRestore && !offline && (
                          <Tooltip title={restorable ? t('restore') : why}>
                            <span>
                              <IconButton size='small' aria-label={t('restore')} disabled={!restorable || d.busy} onClick={() => setRestoring({ snapshot: snap, mode: 'in-place' })}>
                                <i className='ri-history-line' style={{ fontSize: 17 }} />
                              </IconButton>
                            </span>
                          </Tooltip>
                        )}
                        {d.canDelete && !offline && (
                          <Tooltip title={t('delete')}>
                            <span>
                              <IconButton size='small' aria-label={t('delete')} disabled={d.busy} onClick={() => setDeleting(snap)}>
                                <i className='ri-delete-bin-line' style={{ fontSize: 17 }} />
                              </IconButton>
                            </span>
                          </Tooltip>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </Box>
      )}
      {settingsOpen && (
        <EtcdSettingsDialog
          clusterId={clusterId}
          current={s ?? null}
          defaults={d.defaults}
          schedules={d.schedules}
          onClose={() => setSettingsOpen(false)}
          onApplied={() => { setSettingsOpen(false); reload() }}
        />
      )}
      {snapshotOpen && (
        <EtcdSnapshotDialog
          clusterId={clusterId}
          server={d.firstServer ?? null}
          target={s?.target?.name ?? null}
          onClose={() => setSnapshotOpen(false)}
          onStarted={where => {
            setSnapshotOpen(false)
            pending.current = { where, at: Date.now() }
            reload()
          }}
        />
      )}
      {deleting && (
        <Dialog open onClose={deleteBusy ? undefined : () => setDeleting(null)} maxWidth='xs' fullWidth>
          <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-delete-bin-line' style={{ fontSize: 20 }} />
            <Box sx={{ flex: 1 }}>{t('deleteTitle')}</Box>
          </DialogTitle>
          <DialogContent dividers sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 1 }} data-testid='delete-snapshot'>
            <Typography variant='body2' sx={{ fontWeight: 600 }}>{shortName(deleting)}</Typography>
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t(`deleteWhere.${deleting.location}`, { node: deleting.node })}</Typography>
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('deleteFinal')}</Typography>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setDeleting(null)} disabled={deleteBusy}>{t('cancel')}</Button>
            <Button variant='contained' color='error' disabled={deleteBusy} startIcon={deleteBusy ? <K8sSpinner size={14} /> : undefined} onClick={() => { void removeSnapshot(deleting) }}>{t('delete')}</Button>
          </DialogActions>
        </Dialog>
      )}
      {restoring && (
        <EtcdRestoreDialog
          clusterId={clusterId}
          clusterName={d.name || clusterName}
          snapshot={restoring.snapshot}
          mode={restoring.mode}
          nodes={d.rebuild?.nodes ?? []}
          onClose={() => setRestoring(null)}
          onStarted={() => { setRestoring(null); reload() }}
        />
      )}
    </Section>
  )
}

/** The name without its node, which has its own column: "pxc-manual-1796897962" for "pxc-manual-helm-recette-cp-1-1796897962". */
export function shortName(snap: { name: string; node: string }): string {
  return snap.node ? snap.name.replace(`-${snap.node}-`, '-') : snap.name
}


function Section({ title, aside, actions, children }: { title: string; aside?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Box component='section' data-testid='etcd-section' sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
        <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{title}</Typography>
        {aside}
        <Box sx={{ flex: 1 }} />
        {actions && <Box sx={{ display: 'flex', gap: 1 }}>{actions}</Box>}
      </Box>
      {children}
    </Box>
  )
}
