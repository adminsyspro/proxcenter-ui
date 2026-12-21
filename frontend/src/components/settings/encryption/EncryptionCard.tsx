'use client'

// State of the keys that seal the stored secrets (roadmap#311), with the data
// key rotation and the recovery key. One value per line. The key-encrypting
// key itself is set in the installation's configuration, never here; the
// recovery key is used on the key-unavailable page, the only one reachable
// when the keys are lost.

import { useCallback, useEffect, useState } from 'react'

import {
  Alert, Box, Button, Card, CardContent, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Snackbar,
  Stack, Tooltip, Typography,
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
  rewrapBlocked: 'recovery_key_required' | null
}

const ERRORS = new Set(['rotation_in_progress', 'recovery_key_exists'])

// While a rotation is under way the card follows it: the new key becomes
// active within a minute, the previous one retires a minute or two later.
const FOLLOW_MS = 5_000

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
  const [dialog, setDialog] = useState<'rotate' | 'recovery' | 'replace' | null>(null)
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null)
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

  const inFlight = Boolean(status?.keys.some(k => k.state === 'pending' || k.state === 'retiring'))

  useEffect(() => {
    if (!inFlight) return
    const timer = setInterval(() => void load(), FOLLOW_MS)
    return () => clearInterval(timer)
  }, [inFlight, load])

  const close = () => {
    setDialog(null)
    setRecoveryKey(null)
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

  async function createRecovery(replace = false) {
    setDialog('recovery')
    const data = await post('/api/v1/settings/encryption/recovery-key', replace ? { replace: true } : undefined)
    if (data?.recoveryKey) setRecoveryKey(data.recoveryKey)
  }

  if (!status) return null

  const active = status.keys.find(k => k.kid === status.activeKid)
  const pending = status.keys.find(k => k.state === 'pending')
  const retiring = status.keys.filter(k => k.state === 'retiring')
  const waiting = Boolean(pending)
  const unreadable = status.remaining.unreadable ?? 0
  const toMove = Object.entries(status.remaining).filter(([kid]) => kid !== 'unreadable' && kid !== status.activeKid).reduce((sum, [, n]) => sum + n, 0)
  const providerLabel = (t.has(`providers.${status.provider.kind}`) ? t(`providers.${status.provider.kind}` as 'providers.appsecret') : status.provider.kind)
  // The file names the install and the day: a recovery key opens only its own install.
  const host = typeof window === 'undefined' ? 'proxcenter' : window.location.host
  const day = new Date().toISOString().slice(0, 10)
  const download = recoveryKey ? `data:text/plain;charset=utf-8,${encodeURIComponent(`ProxCenter recovery key\nInstall: ${host}\nCreated: ${day}\n${recoveryKey}\n`)}` : undefined
  const downloadName = `proxcenter-recovery-key-${host.replace(/[^\w.-]+/g, '-')}-${day}.txt`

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
          {status.rewrapBlocked === 'recovery_key_required' && <Alert severity='warning'>{t('rewrapBlocked')}</Alert>}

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
          {pending && (
            <Line label=''>
              <CircularProgress size={12} thickness={5} aria-label={t('pendingKey', { kid: pending.kid })} />
              <Typography variant='caption' color='text.secondary'>{t('pendingKey', { kid: pending.kid })}</Typography>
            </Line>
          )}
          {retiring.map(k => (
            <Line key={k.kid} label=''>
              <CircularProgress size={12} thickness={5} aria-label={t('retiringKey', { kid: k.kid })} />
              <Typography variant='caption' color='text.secondary'>{t('retiringKey', { kid: k.kid })}</Typography>
            </Line>
          ))}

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
              <Tooltip title={t('recoveryReplace')}>
                <IconButton size='small' aria-label={t('recoveryReplace')} onClick={() => setDialog('replace')}>
                  <i className='ri-refresh-line' style={{ fontSize: 16 }} />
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

      <Dialog open={dialog === 'replace'} onClose={close} maxWidth='sm' fullWidth>
        <DialogTitle>{t('recoveryReplaceTitle')}</DialogTitle>
        <DialogContent>
          <Typography variant='body2'>{t('recoveryReplaceBody')}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={close}>{t('cancel')}</Button>
          <Button variant='contained' color='warning' onClick={() => void createRecovery(true)}>{t('recoveryReplaceConfirm')}</Button>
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
              <Button component='a' href={download} download={downloadName}>{t('recoveryDownload')}</Button>
              <Button variant='contained' onClick={() => { close(); void load() }}>{t('recoverySaved')}</Button>
            </>
          ) : <Button onClick={close}>{t('cancel')}</Button>}
        </DialogActions>
      </Dialog>

      <Snackbar open={Boolean(toast)} autoHideDuration={4000} onClose={() => setToast(null)} message={toast ?? ''} />
    </Card>
  )
}
