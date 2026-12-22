'use client'
import { useCallback, useEffect, useState } from 'react'
import { Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sLoading from '@/components/k8s/K8sLoading'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { BackupTargetListItem } from '@/lib/backups/targets'
import { BackupTargetForm, type TargetSaved } from './BackupTargetForm'

type Load = { state: 'loading' } | { state: 'error' } | { state: 'ready'; targets: BackupTargetListItem[] }
type Notice = { severity: 'success' | 'warning' | 'error'; text: string }
const CHIP_SX = { height: 22, fontSize: '0.75rem' } as const

/**
 * The S3 storages of the organization the clusters keep their backups in:
 * listed with the clusters using each one, added, changed (the clusters
 * using it get the change at once) and deleted once no cluster uses it.
 * Nothing is ever deleted in a bucket from here.
 */
export function BackupStorageTab() {
  const t = useTranslations('kubernetes.backupStorage')
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [tick, setTick] = useState(0)
  const [editing, setEditing] = useState<BackupTargetListItem | 'new' | null>(null)
  const [deleting, setDeleting] = useState<BackupTargetListItem | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const reload = useCallback(() => setTick(n => n + 1), [])

  useEffect(() => {
    const ac = new AbortController()
    fetch('/api/v1/k8s/backup-targets', { signal: ac.signal, cache: 'no-store' })
      .then(async res => {
        const body = res.ok ? await res.json().catch(() => null) : null
        setLoad(Array.isArray(body?.targets) ? { state: 'ready', targets: body.targets } : { state: 'error' })
      })
      .catch(() => { if (!ac.signal.aborted) setLoad({ state: 'error' }) })
    return () => ac.abort()
  }, [tick])

  const saved = (name: string, result?: TargetSaved) => {
    const wasNew = editing === 'new'
    setEditing(null)
    const failed = result?.clusters?.failed ?? []
    const updated = result?.clusters?.updated ?? []
    if (failed.length > 0) setNotice({ severity: 'warning', text: t('savedSomeFailed', { name, clusters: failed.join(', ') }) })
    else if (updated.length > 0) setNotice({ severity: 'success', text: t('savedPropagated', { name, clusters: updated.join(', ') }) })
    else setNotice({ severity: 'success', text: t(wasNew ? 'added' : 'saved', { name }) })
    reload()
  }

  const remove = async (target: BackupTargetListItem) => {
    setDeleteBusy(true)
    const res = await fetch(`/api/v1/k8s/backup-targets/${encodeURIComponent(target.id)}`, { method: 'DELETE' }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setDeleteBusy(false)
    setDeleting(null)
    if (res?.ok) setNotice({ severity: 'success', text: t('deleted', { name: target.name }) })
    else if (body?.error === 'in_use') setNotice({ severity: 'error', text: t('inUse', { clusters: (body.clusters ?? []).join(', ') }) })
    else setNotice({ severity: 'error', text: t('deleteFailed') })
    reload()
  }

  return (
    <Box component='section' data-testid='backup-storage' sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <Typography variant='body2' sx={{ color: 'text.secondary', flex: 1 }}>{t('intro')}</Typography>
        <Button size='small' variant='contained' startIcon={<i className='ri-add-line' />} onClick={() => { setNotice(null); setEditing('new') }}>{t('add')}</Button>
      </Box>
      {notice && <Alert severity={notice.severity} onClose={() => setNotice(null)}>{notice.text}</Alert>}
      {load.state === 'loading' && <K8sLoading minHeight={120} />}
      {load.state === 'error' && <Alert severity='error'>{t('loadError')}</Alert>}
      {load.state === 'ready' && load.targets.length === 0 && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>}
      {load.state === 'ready' && load.targets.length > 0 && (
        <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', overflow: 'hidden' }}>
          <Table size='small' data-testid='backup-storage-list' sx={{ '& td, & th': { px: 1.25 } }}>
            <TableHead>
              <TableRow>
                <TableCell>{t('col.name')}</TableCell>
                <TableCell>{t('col.endpoint')}</TableCell>
                <TableCell>{t('col.location')}</TableCell>
                <TableCell>{t('col.usedBy')}</TableCell>
                <TableCell align='right' />
              </TableRow>
            </TableHead>
            <TableBody>
              {load.targets.map(x => {
                const inUse = x.clusters.length > 0
                return (
                  <TableRow key={x.id} hover data-testid='backup-storage-row'>
                    <TableCell sx={{ fontWeight: 600 }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}><i className='ri-database-2-line' style={{ fontSize: 15, opacity: 0.75, fontWeight: 400 }} aria-hidden /><span>{x.name}</span></Box>
                    </TableCell>
                    <TableCell>
                      {x.endpoint}
                      {x.insecure && <Chip size='small' variant='outlined' label={t('http')} sx={{ ...CHIP_SX, ml: 0.75 }} />}
                    </TableCell>
                    <TableCell>{x.folder ? `${x.bucket}/${x.folder}` : x.bucket}</TableCell>
                    <TableCell>
                      {inUse
                        ? <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>{x.clusters.map(c => <Chip key={c} size='small' variant='outlined' icon={<img src='/images/kubernetes-logo.svg' alt='' width={12} height={12} />} label={c} sx={{ ...CHIP_SX, '& .MuiChip-icon': { ml: 0.75, mr: -0.25 } }} />)}</Box>
                        : <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('unused')}</Typography>}
                    </TableCell>
                    <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
                      <Tooltip title={t('edit')}>
                        <IconButton size='small' aria-label={t('edit')} onClick={() => { setNotice(null); setEditing(x) }}>
                          <i className='ri-pencil-line' style={{ fontSize: 18 }} />
                        </IconButton>
                      </Tooltip>
                      <Tooltip title={inUse ? t('deleteInUse', { clusters: x.clusters.join(', ') }) : t('delete')}>
                        <span>
                          <IconButton size='small' aria-label={t('delete')} disabled={inUse} onClick={() => { setNotice(null); setDeleting(x) }}>
                            <i className='ri-delete-bin-line' style={{ fontSize: 18 }} />
                          </IconButton>
                        </span>
                      </Tooltip>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </Box>
      )}
      {editing && (
        <Dialog open onClose={() => setEditing(null)} maxWidth='sm' fullWidth>
          <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className={editing === 'new' ? 'ri-add-line' : 'ri-pencil-line'} style={{ fontSize: 20 }} />
            <Box sx={{ flex: 1 }}>{editing === 'new' ? t('addTitle') : t('editTitle', { name: editing.name })}</Box>
          </DialogTitle>
          <DialogContent dividers sx={{ pt: '20px !important' }}>
            {editing !== 'new' && editing.clusters.length > 0 && (
              <Typography variant='body2' sx={{ color: 'text.secondary', mb: 1.5 }}>{t('editUsedBy', { clusters: editing.clusters.join(', ') })}</Typography>
            )}
            <BackupTargetForm
              bare
              initial={editing === 'new' ? undefined : editing}
              usedBy={editing === 'new' ? [] : editing.clusters}
              onCancel={() => setEditing(null)}
              onSaved={(target, result) => saved(target.name, result)}
            />
          </DialogContent>
        </Dialog>
      )}
      {deleting && (
        <Dialog open onClose={deleteBusy ? undefined : () => setDeleting(null)} maxWidth='xs' fullWidth>
          <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-delete-bin-line' style={{ fontSize: 20 }} />
            <Box sx={{ flex: 1 }}>{t('deleteTitle')}</Box>
          </DialogTitle>
          <DialogContent dividers sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 1 }} data-testid='delete-storage'>
            <Typography variant='body2' sx={{ fontWeight: 600 }}>{deleting.name}</Typography>
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('deleteKeepsBucket')}</Typography>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setDeleting(null)} disabled={deleteBusy}>{t('cancel')}</Button>
            <Button variant='contained' color='error' disabled={deleteBusy} startIcon={deleteBusy ? <K8sSpinner size={14} /> : undefined} onClick={() => { void remove(deleting) }}>{t('delete')}</Button>
          </DialogActions>
        </Dialog>
      )}
    </Box>
  )
}
