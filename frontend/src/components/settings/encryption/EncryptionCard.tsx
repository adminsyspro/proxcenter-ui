'use client'

// State of the keys that seal the stored secrets (roadmap#311), with the data
// key rotation and the recovery key. One value per line; the rare actions
// (recovery) behind an icon with a tooltip. The key-encrypting key itself is
// set in the installation's configuration, never here.

import { useCallback, useEffect, useState } from 'react'

import {
  Alert, Box, Button, Card, CardContent, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Snackbar,
  Stack, TextField, Tooltip, Typography,
} from '@mui/material'
import { useFormatter, useTranslations } from 'next-intl'

interface KeyInfo { kid: string; state: string; createdAt: string; activatedAt: string | null }
interface Holder { role: string; node: string; seenAt: string }
interface Status {
  provider: { kind: string; ref: string }
  activeKid: string | null
  keys: KeyInfo[]
  remaining: Record<string, number>
  holders: Holder[]
  recoveryKey: boolean
}

const ERRORS = new Set(['rotation_in_progress', 'recovery_key_exists', 'invalid_recovery_key'])

function Line({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '220px 1fr' }, columnGap: 2, alignItems: 'center', minHeight: 32 }}>
      <Typography variant='body2' color='text.secondary'>{label}</Typography>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

export default function EncryptionCard() {
  const t = useTranslations('settings.encryption')
  const format = useFormatter()
  const [status, setStatus] = useState<Status | null>(null)
  const [dialog, setDialog] = useState<'rotate' | 'recovery' | 'recover' | null>(null)
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null)
  const [recoverInput, setRecoverInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // Stable: closes over nothing that changes (see TlsTab).
  const load = useCallback(async () => {
    const res = await fetch('/api/v1/settings/encryption')
    if (!res.ok) return
    const body = await res.json().catch(() => null)
    if (body?.data) setStatus(body.data as Status)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const close = () => {
    setDialog(null)
    setRecoveryKey(null)
    setRecoverInput('')
    setError(null)
  }

  async function post(url: string, body?: unknown): Promise<any | null> {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(ERRORS.has(data?.error) ? data.error : 'generic')
        return null
      }
      return data?.data ?? {}
    } finally {
      setBusy(false)
    }
  }

  async function rotate() {
    if (await post('/api/v1/settings/encryption/rotate')) {
      close()
      setToast(t('rotateStarted'))
      void load()
    }
  }

  async function createRecovery() {
    setDialog('recovery')
    const data = await post('/api/v1/settings/encryption/recovery-key')
    if (data?.recoveryKey) setRecoveryKey(data.recoveryKey)
  }

  async function recover() {
    const data = await post('/api/v1/settings/encryption/recover', { recoveryKey: recoverInput })
    if (data) {
      close()
      setToast(t('recovered', { count: data.moved ?? 0 }))
      void load()
    }
  }

  if (!status) return null

  const active = status.keys.find(k => k.kid === status.activeKid)
  const waiting = status.keys.some(k => k.state === 'pending')
  const unreadable = status.remaining.unreadable ?? 0
  const toMove = Object.entries(status.remaining).filter(([kid]) => kid !== 'unreadable' && kid !== status.activeKid).reduce((sum, [, n]) => sum + n, 0)
  const providerLabel = (t.has(`providers.${status.provider.kind}`) ? t(`providers.${status.provider.kind}` as 'providers.appsecret') : status.provider.kind)
  const download = recoveryKey ? `data:text/plain;charset=utf-8,${encodeURIComponent(`ProxCenter recovery key\n${recoveryKey}\n`)}` : undefined

  return (
    <Card variant='outlined'>
      <CardContent>
        <Stack spacing={1.5}>
          <Box>
            <Typography variant='subtitle1' fontWeight={600}>{t('title')}</Typography>
            <Typography variant='body2' color='text.secondary'>{t('desc')}</Typography>
          </Box>

          {unreadable > 0 && <Alert severity='warning'>{t('unreadable', { count: unreadable })}</Alert>}

          <Line label={t('provider')}>
            <Typography variant='body2'>{providerLabel}</Typography>
            <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace' }}>{status.provider.ref}</Typography>
            <Tooltip title={t('providerHint')}>
              <i className='ri-information-line' aria-label={t('providerHint')} style={{ fontSize: 16, opacity: 0.6 }} />
            </Tooltip>
          </Line>

          <Line label={t('activeKey')}>
            {active ? (
              <>
                <Typography variant='body2' sx={{ fontFamily: 'monospace' }}>{active.kid}</Typography>
                {active.activatedAt && (
                  <Typography variant='caption' color='text.secondary'>
                    {t('activeKeySince', { date: format.dateTime(new Date(active.activatedAt), { dateStyle: 'medium', timeStyle: 'short' }) })}
                  </Typography>
                )}
              </>
            ) : <Typography variant='body2' color='text.secondary'>{t('noActiveKey')}</Typography>}
          </Line>

          <Line label={t('secrets')}>
            <Typography variant='body2'>{toMove > 0 ? t('toMove', { count: toMove }) : t('allMoved')}</Typography>
          </Line>

          <Line label={t('processes')}>
            <Typography variant='body2'>{status.holders.length}</Typography>
            <Tooltip title={
              <Box>
                <Typography variant='caption' component='div' sx={{ mb: 0.5 }}>{t('processesHint')}</Typography>
                {status.holders.map(h => <Typography key={`${h.role}-${h.node}-${h.seenAt}`} variant='caption' component='div'>{h.role} · {h.node}</Typography>)}
              </Box>
            }>
              <i className='ri-information-line' aria-label={t('processesHint')} style={{ fontSize: 16, opacity: 0.6 }} />
            </Tooltip>
          </Line>

          <Line label={t('recoveryKey')}>
            <Chip size='small' variant='outlined' color={status.recoveryKey ? 'success' : 'default'} label={status.recoveryKey ? t('recoverySet') : t('recoveryMissing')} />
            {status.recoveryKey && (
              <Tooltip title={t('recover')}>
                <IconButton size='small' aria-label={t('recover')} onClick={() => setDialog('recover')}>
                  <i className='ri-key-line' style={{ fontSize: 16 }} />
                </IconButton>
              </Tooltip>
            )}
          </Line>

          <Stack direction='row' spacing={1} sx={{ pt: 1 }}>
            <Button variant='outlined' size='small' disabled={waiting} onClick={() => setDialog('rotate')}>{t('rotate')}</Button>
            {!status.recoveryKey && <Button variant='outlined' size='small' onClick={() => void createRecovery()}>{t('recoveryCreate')}</Button>}
          </Stack>
        </Stack>
      </CardContent>

      <Dialog open={dialog === 'rotate'} onClose={close} maxWidth='sm' fullWidth>
        <DialogTitle>{t('rotateTitle')}</DialogTitle>
        <DialogContent>
          <Typography variant='body2'>{t('rotateBody')}</Typography>
          {error && <Alert severity='error' sx={{ mt: 2 }}>{t(`errors.${error}` as 'errors.generic')}</Alert>}
        </DialogContent>
        <DialogActions>
          <Button onClick={close}>{t('cancel')}</Button>
          <Button variant='contained' disabled={busy} onClick={() => void rotate()}>{t('rotateConfirm')}</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={dialog === 'recovery'} onClose={recoveryKey ? undefined : close} maxWidth='sm' fullWidth>
        <DialogTitle>{t('recoveryTitle')}</DialogTitle>
        <DialogContent>
          <Typography variant='body2' sx={{ mb: 2 }}>{t('recoveryBody')}</Typography>
          {recoveryKey && (
            <Box sx={{ p: 1.5, borderRadius: 1, border: 1, borderColor: 'divider', fontFamily: 'monospace', fontSize: 13, wordBreak: 'break-all' }}>{recoveryKey}</Box>
          )}
          {error && <Alert severity='error' sx={{ mt: 2 }}>{t(`errors.${error}` as 'errors.generic')}</Alert>}
        </DialogContent>
        <DialogActions>
          {recoveryKey ? (
            <>
              <Button onClick={() => { void navigator.clipboard?.writeText(recoveryKey); setToast(t('recoveryCopied')) }}>{t('recoveryCopy')}</Button>
              <Button component='a' href={download} download='proxcenter-recovery-key.txt'>{t('recoveryDownload')}</Button>
              <Button variant='contained' onClick={() => { close(); void load() }}>{t('recoverySaved')}</Button>
            </>
          ) : <Button onClick={close}>{t('cancel')}</Button>}
        </DialogActions>
      </Dialog>

      <Dialog open={dialog === 'recover'} onClose={close} maxWidth='sm' fullWidth>
        <DialogTitle>{t('recoverTitle')}</DialogTitle>
        <DialogContent>
          <Typography variant='body2' sx={{ mb: 2 }}>{t('recoverBody')}</Typography>
          <TextField
            label={t('recoverField')} value={recoverInput} onChange={e => setRecoverInput(e.target.value)}
            fullWidth size='small' multiline minRows={2} autoComplete='off' slotProps={{ htmlInput: { spellCheck: false, style: { fontFamily: 'monospace' } } }}
          />
          {error && <Alert severity='error' sx={{ mt: 2 }}>{t(`errors.${error}` as 'errors.generic')}</Alert>}
        </DialogContent>
        <DialogActions>
          <Button onClick={close}>{t('cancel')}</Button>
          <Button variant='contained' disabled={busy || !recoverInput.trim()} onClick={() => void recover()}>{t('recoverConfirm')}</Button>
        </DialogActions>
      </Dialog>

      <Snackbar open={Boolean(toast)} autoHideDuration={4000} onClose={() => setToast(null)} message={toast ?? ''} />
    </Card>
  )
}
