'use client'
import { useEffect, useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, MenuItem, Select, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { BackupTargetView } from '@/lib/backups/targets'
import type { EtcdSettingsView } from '@/lib/k8s/etcd/settings'
import { BackupTargetForm } from './BackupTargetForm'
import { scheduleLabel } from './etcdUi'

const NEW_TARGET = '__new__'
const ROW_SX = { display: 'flex', alignItems: 'center', gap: 2, minHeight: 40 } as const
const LABEL_SX = { flex: 1, minWidth: 0 } as const

/**
 * The etcd snapshot settings of a cluster: how often, how many are kept on
 * each server, and the S3 target they are copied to (with how many are kept
 * there). A target is chosen among the tenant's, or declared here. Applying
 * restarts the servers one by one, which the dialog says before.
 */
export function EtcdSettingsDialog({ clusterId, current, defaults, schedules, onClose, onApplied }: {
  clusterId: string
  current: EtcdSettingsView | null
  defaults: { scheduleCron: string; retention: number; s3Retention: number }
  schedules: string[]
  onClose: () => void
  onApplied: () => void
}) {
  const t = useTranslations('kubernetes.etcd')
  const [targets, setTargets] = useState<BackupTargetView[] | null>(null)
  const [scheduleCron, setScheduleCron] = useState(current?.scheduleCron ?? defaults.scheduleCron)
  const [retention, setRetention] = useState(current?.retention ?? defaults.retention)
  const [s3Retention, setS3Retention] = useState(current?.s3Retention ?? defaults.s3Retention)
  const [targetId, setTargetId] = useState<string>(current?.target?.id ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    fetch('/api/v1/k8s/backup-targets', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(d => setTargets(Array.isArray(d?.targets) ? d.targets : []))
      .catch(() => setTargets([]))
  }, [])

  const apply = async () => {
    setBusy(true)
    setError(null)
    const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/etcd`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scheduleCron, retention, s3Retention, targetId: targetId || null }),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setBusy(false)
    if (res?.ok) { onApplied(); return }
    const code = typeof body?.error === 'string' ? body.error : 'generic'
    setError(t.has(`settingsError.${code}`) ? t(`settingsError.${code}`) : t('settingsError.generic'))
  }

  const scheduleChoices = schedules.includes(scheduleCron) ? schedules : [...schedules, scheduleCron]
  const retentionOk = Number.isInteger(retention) && retention >= 1 && retention <= 100 && Number.isInteger(s3Retention) && s3Retention >= 1 && s3Retention <= 100

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className='ri-settings-3-line' style={{ fontSize: 20 }} />
        <Box sx={{ flex: 1 }}>{t('settingsTitle')}</Box>
        <IconButton size='small' onClick={onClose} disabled={busy} aria-label={t('close')}><i className='ri-close-line' /></IconButton>
      </DialogTitle>
      <DialogContent dividers sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 1 }}>
        <Box sx={ROW_SX}>
          <Typography variant='body2' sx={LABEL_SX}>{t('field.schedule')}</Typography>
          <Select size='small' value={scheduleCron} onChange={e => setScheduleCron(e.target.value)} sx={{ ...SMALL_SELECT_SX, minWidth: 200 }} inputProps={{ 'aria-label': t('field.schedule') }}>
            {scheduleChoices.map(c => <MenuItem key={c} value={c}>{scheduleLabel(t, c)}</MenuItem>)}
          </Select>
        </Box>
        <Box sx={ROW_SX}>
          <Typography variant='body2' sx={LABEL_SX}>{t('field.retention')}</Typography>
          <TextField size='small' type='number' value={retention} onChange={e => setRetention(Number(e.target.value))} sx={{ width: 110 }} slotProps={{ htmlInput: { min: 1, max: 100, 'aria-label': t('field.retention') } }} />
        </Box>
        <Box sx={ROW_SX}>
          <Typography variant='body2' sx={LABEL_SX}>{t('field.target')}</Typography>
          <Select
            size='small' value={targets === null ? '' : targetId} displayEmpty onChange={e => setTargetId(e.target.value)}
            sx={{ ...SMALL_SELECT_SX, minWidth: 200 }} inputProps={{ 'aria-label': t('field.target') }} disabled={targets === null}
          >
            <MenuItem value=''>{t('noTarget')}</MenuItem>
            {(targets ?? []).map(x => <MenuItem key={x.id} value={x.id}>{x.name}</MenuItem>)}
            <MenuItem value={NEW_TARGET}>
              <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75, lineHeight: 'inherit', verticalAlign: 'top' }}>
                <i className='ri-add-line' style={{ fontSize: 16, lineHeight: 1 }} />{t('newTarget')}
              </Box>
            </MenuItem>
          </Select>
        </Box>
        {targetId === NEW_TARGET && (
          <BackupTargetForm
            onCancel={() => setTargetId(current?.target?.id ?? '')}
            onSaved={(created: BackupTargetView) => { setTargets(list => [...(list ?? []), created].sort((a, b) => a.name.localeCompare(b.name))); setTargetId(created.id) }}
          />
        )}
        {targetId && targetId !== NEW_TARGET && (
          <Box sx={ROW_SX}>
            <Typography variant='body2' sx={LABEL_SX}>{t('field.s3Retention')}</Typography>
            <TextField size='small' type='number' value={s3Retention} onChange={e => setS3Retention(Number(e.target.value))} sx={{ width: 110 }} slotProps={{ htmlInput: { min: 1, max: 100, 'aria-label': t('field.s3Retention') } }} />
          </Box>
        )}
        <Alert severity='warning' sx={{ mt: 1 }} data-testid='etcd-restart-warning'>{t('restartWarning')}</Alert>
        {error && <Alert severity='error' onClose={() => setError(null)}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant='contained' onClick={() => { void apply() }} disabled={busy || !retentionOk || targetId === NEW_TARGET} startIcon={busy ? <K8sSpinner size={14} /> : undefined}>
          {t('apply')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
