'use client'
import { useState } from 'react'
import { Alert, Box, Button, FormControlLabel, Switch, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { BackupTargetView } from '@/lib/backups/targets'

type Fields = { name: string; endpoint: string; bucket: string; folder: string; region: string; accessKey: string; secretKey: string; insecure: boolean; skipTlsVerify: boolean }
const EMPTY: Fields = { name: '', endpoint: '', bucket: '', folder: 'proxcenter', region: '', accessKey: '', secretKey: '', insecure: false, skipTlsVerify: false }
const TEXT_FIELDS: (keyof Fields)[] = ['name', 'endpoint', 'bucket', 'folder', 'region', 'accessKey', 'secretKey']

const LOCATION_FIELDS: (keyof Fields)[] = ['endpoint', 'bucket', 'folder']

export type TargetSaved = { target: BackupTargetView; clusters?: { updated: string[]; failed: string[] } }

/**
 * Declares an S3 target of the tenant, or changes one (`initial`): its access
 * is checked first (one read-only listing of the bucket), then it is saved.
 * The secret key goes to ProxCenter once and is never shown again; on a
 * change, left empty it stays as stored. `bare` drops the frame, for a dialog.
 */
export function BackupTargetForm({ initial, usedBy = [], bare = false, onCancel, onSaved }: {
  initial?: BackupTargetView
  usedBy?: string[]
  bare?: boolean
  onCancel: () => void
  onSaved: (t: BackupTargetView, saved?: TargetSaved) => void
}) {
  const t = useTranslations('kubernetes.etcd.target')
  const start: Fields = initial
    ? { name: initial.name, endpoint: initial.endpoint, bucket: initial.bucket, folder: initial.folder, region: initial.region, accessKey: initial.accessKey, secretKey: '', insecure: initial.insecure, skipTlsVerify: initial.skipTlsVerify }
    : EMPTY
  const [f, setF] = useState<Fields>(start)
  const [busy, setBusy] = useState(false)
  const [checked, setChecked] = useState(false)
  const [message, setMessage] = useState<{ severity: 'success' | 'error'; text: string } | null>(null)
  const set = (k: keyof Fields, v: string | boolean) => { setF(x => ({ ...x, [k]: v })); setChecked(false); setMessage(null) }

  const send = async (url: string, method = 'POST', extra: Record<string, unknown> = {}) => {
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...f, ...extra }) }).catch(() => null)
    return { res, body: await res?.json().catch(() => null) }
  }

  const test = async () => {
    setBusy(true)
    const { res, body } = await send('/api/v1/k8s/backup-targets/test', 'POST', initial ? { id: initial.id } : {})
    setBusy(false)
    if (res?.ok && body?.ok) { setChecked(true); setMessage({ severity: 'success', text: t('checkOk') }); return }
    if (body?.field) { setMessage({ severity: 'error', text: t('invalidField', { field: t(`field.${body.field}`) }) }); return }
    setMessage({ severity: 'error', text: t(`check.${typeof body?.code === 'string' ? body.code : 'unreachable'}`) })
  }

  const save = async () => {
    setBusy(true)
    const { res, body } = initial
      ? await send(`/api/v1/k8s/backup-targets/${encodeURIComponent(initial.id)}`, 'PATCH')
      : await send('/api/v1/k8s/backup-targets')
    setBusy(false)
    if (res?.ok && body?.target) { onSaved(body.target, body as TargetSaved); return }
    setMessage({ severity: 'error', text: body?.error === 'name_taken' ? t('nameTaken') : t('saveFailed') })
  }

  const complete = !!(f.name && f.endpoint && f.bucket && f.accessKey && (f.secretKey || initial))
  // Moving a target in use leaves the snapshots already copied where they were.
  const moved = !!initial && usedBy.length > 0 && LOCATION_FIELDS.some(k => f[k] !== start[k])

  return (
    <Box
      data-testid='backup-target-form'
      sx={bare
        ? { display: 'flex', flexDirection: 'column', gap: 1.25 }
        : { border: '1px solid', borderColor: 'divider', borderRadius: 'var(--proxcenter-card-radius)', p: 2, display: 'flex', flexDirection: 'column', gap: 1.25 }}
    >
      {!bare && <Typography variant='subtitle2'>{t('title')}</Typography>}
      {TEXT_FIELDS.map(k => (
        <TextField
          key={k} size='small' label={t(`field.${k}`)} value={f[k] as string} onChange={e => set(k, e.target.value)} disabled={busy}
          type={k === 'secretKey' ? 'password' : 'text'} autoComplete={k === 'secretKey' ? 'new-password' : 'off'}
          helperText={k === 'endpoint' ? t('endpointHelp') : k === 'folder' ? t('folderHelp') : k === 'secretKey' && initial ? t('secretKeepHelp') : undefined}
        />
      ))}
      <FormControlLabel control={<Switch size='small' checked={f.insecure} onChange={e => set('insecure', e.target.checked)} disabled={busy} />} label={<Typography variant='body2'>{t('field.insecure')}</Typography>} />
      {!f.insecure && (
        <FormControlLabel control={<Switch size='small' checked={f.skipTlsVerify} onChange={e => set('skipTlsVerify', e.target.checked)} disabled={busy} />} label={<Typography variant='body2'>{t('field.skipTlsVerify')}</Typography>} />
      )}
      {moved && <Alert severity='warning' data-testid='target-moved'>{t('movedWarning')}</Alert>}
      {message && <Alert severity={message.severity}>{message.text}</Alert>}
      <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1 }}>
        <Button size='small' onClick={onCancel} disabled={busy}>{t('cancel')}</Button>
        <Button size='small' variant='outlined' onClick={() => { void test() }} disabled={busy || !complete} startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-plug-line' />}>{t('test')}</Button>
        <Button size='small' variant='contained' onClick={() => { void save() }} disabled={busy || !checked}>{t('save')}</Button>
      </Box>
    </Box>
  )
}
