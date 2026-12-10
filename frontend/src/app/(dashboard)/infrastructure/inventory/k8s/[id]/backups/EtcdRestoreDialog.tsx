'use client'
import { useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, TextField, Typography } from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import TwoFactorReauthDialog, { type ReauthCredential } from '@/components/profile/TwoFactorReauthDialog'
import type { EtcdSnapshot } from '@/lib/k8s/server/etcdOps'

const KNOWN = new Set(['confirm_mismatch', 'two_factor_required', 'reauth_failed', 'snapshot_not_found', 'snapshot_not_on_first_server', 'target_not_found', 'cluster_unreachable', 'run_not_changeable', 'connection_busy', 'unavailable', 'session_required'])

/**
 * Restoring a cluster onto an etcd snapshot: what it does (the whole cluster
 * stops, what changed since is lost) one fact per line, the cluster's name
 * typed again, then both factors.
 */
export function EtcdRestoreDialog({ clusterId, clusterName, snapshot, onClose, onStarted }: {
  clusterId: string
  clusterName: string
  snapshot: EtcdSnapshot
  onClose: () => void
  onStarted: () => void
}) {
  const t = useTranslations('kubernetes.etcd.restoreDialog')
  const locale = useLocale()
  const [confirm, setConfirm] = useState('')
  const [reauth, setReauth] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const start = async (credential: ReauthCredential) => {
    setBusy(true)
    setError(null)
    const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/etcd/restore`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot: snapshot.id, confirm, ...credential }),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setBusy(false)
    setReauth(false)
    if (res?.ok) { onStarted(); return }
    setError(t(`error.${KNOWN.has(body?.error) ? body.error : 'generic'}`))
  }

  const when = snapshot.createdAt ? new Date(snapshot.createdAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : ''

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className='ri-history-line' style={{ fontSize: 20 }} />
        <Box sx={{ flex: 1 }}>{t('title', { name: clusterName })}</Box>
        <IconButton size='small' onClick={onClose} disabled={busy} aria-label={t('cancel')}><i className='ri-close-line' /></IconButton>
      </DialogTitle>
      <DialogContent dividers sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 1.5 }}>
        <Box>
          <Typography variant='body2' sx={{ fontWeight: 600 }}>{snapshot.name}</Typography>
          <Typography variant='caption' color='text.secondary'>{t('from', { date: when, node: snapshot.node, location: t(`location.${snapshot.location}`) })}</Typography>
        </Box>
        <Alert severity='error' icon={<i className='ri-alert-line' />}>
          <Box component='ul' sx={{ m: 0, pl: 2 }} data-testid='restore-effects'>
            <li>{t('effect.stop')}</li>
            <li>{t('effect.lost')}</li>
            <li>{t('effect.volumes')}</li>
            <li>{t('effect.kept')}</li>
          </Box>
        </Alert>
        <TextField
          size='small' label={t('confirmLabel', { name: clusterName })} value={confirm} onChange={e => setConfirm(e.target.value)} disabled={busy}
          autoComplete='off' slotProps={{ htmlInput: { 'aria-label': t('confirmLabel', { name: clusterName }) } }}
        />
        {error && <Alert severity='error' onClose={() => setError(null)}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant='contained' color='error' disabled={busy || confirm !== clusterName} onClick={() => setReauth(true)}>{t('confirm')}</Button>
      </DialogActions>
      <TwoFactorReauthDialog open={reauth} onClose={() => setReauth(false)} onConfirm={start} title={t('reauthTitle')} passwordRequired />
    </Dialog>
  )
}
