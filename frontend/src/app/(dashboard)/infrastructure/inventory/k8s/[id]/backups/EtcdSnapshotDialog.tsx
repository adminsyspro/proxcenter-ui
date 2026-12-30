'use client'
import { useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Radio, RadioGroup, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { errorKey } from './etcdUi'

type Where = 'local' | 's3'

/**
 * Confirms a snapshot taken now and asks where it goes: on the first server
 * only, or there and on the S3 target of the cluster settings. The file
 * always stays on the server; S3 is offered only when the cluster has a target.
 * The snapshot runs in the background; the section follows it.
 */
export function EtcdSnapshotDialog({ clusterId, server, target, onClose, onStarted }: {
  clusterId: string
  server: string | null
  target: string | null
  onClose: () => void
  onStarted: (where: Where) => void
}) {
  const t = useTranslations('kubernetes.etcd')
  const [where, setWhere] = useState<Where>(target ? 's3' : 'local')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const node = server ?? t('snapshotDialog.firstServer')

  const save = async () => {
    setSaving(true)
    setError(null)
    const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/etcd/snapshot`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ s3: where === 's3' }),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setSaving(false)
    if (res?.ok) onStarted(where)
    else setError(t(`error.${errorKey(body?.error)}`))
  }

  return (
    <Dialog open onClose={saving ? undefined : onClose} maxWidth='xs' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className='ri-camera-line' style={{ fontSize: 20 }} />
        <Box sx={{ flex: 1 }}>{t('snapshotDialog.title')}</Box>
      </DialogTitle>
      <DialogContent dividers sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 1 }} data-testid='take-snapshot'>
        <Typography variant='body2'>{t('snapshotDialog.on', { node })}</Typography>
        <Typography variant='body2' sx={{ fontWeight: 600, mt: 1 }}>{t('snapshotDialog.where')}</Typography>
        <RadioGroup value={where} onChange={e => setWhere(e.target.value as Where)}>
          <FormControlLabel value='local' disabled={saving} control={<Radio size='small' />} label={t('snapshotDialog.local', { node })} />
          <FormControlLabel value='s3' disabled={saving || !target} control={<Radio size='small' />} label={target ? t('snapshotDialog.s3', { node, target }) : t('snapshotDialog.s3None')} />
        </RadioGroup>
        {!target && <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('snapshotDialog.noTarget')}</Typography>}
        <Typography variant='body2' sx={{ color: 'text.secondary', mt: 1 }}>{t('snapshotDialog.kept')}</Typography>
        {error && <Alert severity='error'>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>{t('cancel')}</Button>
        <Button variant='contained' disabled={saving} startIcon={saving ? <K8sSpinner size={14} /> : <i className='ri-camera-line' />} onClick={() => { void save() }}>
          {t('takeSnapshot')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
