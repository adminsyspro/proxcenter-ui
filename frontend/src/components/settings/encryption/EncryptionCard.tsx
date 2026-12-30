'use client'

// State of the keys that seal the stored secrets (roadmap#311), with the data
// key rotation, the key-encrypting key (a KMS set here, else the
// installation's configuration: key file, APP_SECRET) and the recovery key.
// One value per line. The recovery key is used on the key-unavailable page,
// the only one reachable when the keys are lost.

import { useCallback, useEffect, useState } from 'react'

import {
  Alert, Box, Button, Card, CardContent, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Snackbar,
  Stack, Tooltip, Typography,
} from '@mui/material'
import { useFormatter, useTranslations } from 'next-intl'

import KekDialog, { type KekForm } from './KekDialog'
import KekProviderIcon from './KekProviderIcon'

interface KeyInfo { kid: string; state: string; createdAt: string; activatedAt: string | null }
interface Holder { role: string; node: string; seenAt: string }
interface Status {
  provider: { kind: string; ref: string; source?: 'settings' | 'config' }
  kekForm?: KekForm | null
  kekChange?: { pending: number } | null
  activeKid: string | null
  /** Set while the first data key of a cluster waits for the nodes to be updated. */
  firstKeyFrom?: string | null
  keys: KeyInfo[]
  remaining: Record<string, number>
  holders: Holder[]
  recoveryKey: boolean
  rewrapBlocked: 'recovery_key_required' | 'license_required' | null
}

const ERRORS = new Set(['rotation_in_progress', 'recovery_key_exists'])

// While a rotation is under way the card follows it: the new key becomes
// active within a minute, the previous one retires a minute or two later.
const FOLLOW_MS = 5_000

function Line({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '220px 1fr' }, columnGap: 2, alignItems: 'center', minHeight: 32 }}>
      <Typography variant='body2' sx={{ color: 'text.secondary' }}>{label}</Typography>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

export default function EncryptionCard() {
  const t = useTranslations('settings.encryption')
  const format = useFormatter()
  const [status, setStatus] = useState<Status | null>(null)
  const [dialog, setDialog] = useState<'rotate' | 'recovery' | 'replace' | 'kek' | null>(null)
  // The recovery key created from the key-encrypting key dialog goes back to
  // it, with what was typed; the pencil opens a fresh one (kekSession).
  const [backToKek, setBackToKek] = useState(false)
  const [kekSession, setKekSession] = useState(0)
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

  // A first key that waits a day is not followed every few seconds.
  const waitsUntil = status?.firstKeyFrom ? new Date(status.firstKeyFrom) : null
  const inFlight = Boolean((!waitsUntil && status?.keys.some(k => k.state === 'pending' || k.state === 'retiring')) || status?.kekChange)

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
  let inProgress: string | null = null
  if (pending) inProgress = t('pendingKey', { kid: pending.kid })
  else if (retiring.length > 0) inProgress = t('retiringKey', { kid: retiring.map(k => k.kid).join(', ') })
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
            <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('title')}</Typography>
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('desc')}</Typography>
          </Box>

          {unreadable > 0 && <Alert severity='warning'>{t('unreadable', { count: unreadable })}</Alert>}

          <Line label={t('provider')}>
            <KekProviderIcon kind={status.provider.kind} />
            <Typography variant='body2'>{providerLabel}</Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary', fontFamily: 'monospace' }}>{status.provider.ref}</Typography>
            <Chip size='small' variant='outlined' label={status.provider.source === 'settings' ? t('sourceSettings') : t('sourceConfig')} />
            <Tooltip title={status.provider.source === 'settings' ? t('providerHintSettings') : t('providerHint')}>
              <i className='ri-information-line' aria-label={t('providerHint')} style={{ fontSize: 16, opacity: 0.6 }} />
            </Tooltip>
            <Tooltip title={status.kekChange ? t('kekChangeBusy') : t('kekChange')}>
              <span>
                <IconButton size='small' aria-label={t('kekChange')} disabled={Boolean(status.kekChange)} onClick={() => { setKekSession(n => n + 1); setDialog('kek') }}>
                  <i className='ri-pencil-line' style={{ fontSize: 16 }} />
                </IconButton>
              </span>
            </Tooltip>
            {status.kekChange && (
              <Box sx={{ flexBasis: '100%', display: 'flex', alignItems: 'center', gap: 1 }}>
                {!status.rewrapBlocked && <CircularProgress size={12} thickness={5} aria-label={t('kekMoving', { count: status.kekChange.pending })} />}
                <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('kekMoving', { count: status.kekChange.pending })}</Typography>
              </Box>
            )}
          </Line>
          {status.rewrapBlocked === 'recovery_key_required' && <Alert severity='warning'>{t('rewrapBlocked')}</Alert>}
          {status.rewrapBlocked === 'license_required' && <Alert severity='warning'>{t('rewrapBlockedLicense')}</Alert>}

          <Line label={t('activeKey')}>
            {active ? (
              <>
                <Typography variant='body2' sx={{ fontFamily: 'monospace' }}>{active.kid}</Typography>
                {active.activatedAt && (
                  <Typography variant='caption' sx={{ color: 'text.secondary' }}>
                    {t('activeKeySince', { date: format.dateTime(new Date(active.activatedAt), { dateStyle: 'medium', timeStyle: 'short' }) })}
                  </Typography>
                )}
              </>
            ) : (
              <Typography variant='body2' sx={{ color: 'text.secondary' }}>
                {waitsUntil && pending
                  ? t('firstKeyWaits', { kid: pending.kid, date: format.dateTime(waitsUntil, { dateStyle: 'medium', timeStyle: 'short' }) })
                  : t('noActiveKey')}
              </Typography>
            )}
            {inProgress && !waitsUntil && (
              <Box sx={{ flexBasis: '100%', display: 'flex', alignItems: 'center', gap: 1 }}>
                <CircularProgress size={12} thickness={5} aria-label={inProgress} />
                <Typography variant='caption' sx={{ color: 'text.secondary' }}>{inProgress}</Typography>
              </Box>
            )}
          </Line>

          {!waitsUntil && (
            <Line label={t('secrets')}>
              <Typography variant='body2'>{toMove > 0 ? t('toMove', { count: toMove }) : t('allMoved')}</Typography>
            </Line>
          )}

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
            <Button variant='outlined' disabled={Boolean(inProgress)} onClick={() => setDialog('rotate')}>{t('rotate')}</Button>
            {!status.recoveryKey && <Button variant='outlined' onClick={() => void createRecovery()}>{t('recoveryCreate')}</Button>}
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
              <Button variant='contained' onClick={() => {
                close()
                void load()
                if (backToKek) {
                  setBackToKek(false)
                  setDialog('kek')
                }
              }}>{t('recoverySaved')}</Button>
            </>
          ) : <Button onClick={close}>{t('cancel')}</Button>}
        </DialogActions>
      </Dialog>

      <KekDialog
        key={kekSession}
        open={dialog === 'kek'}
        form={status.kekForm ?? null}
        recoveryKey={status.recoveryKey}
        onClose={close}
        onCreateRecovery={() => {
          setBackToKek(true)
          void createRecovery()
        }}
        onSaved={changed => {
          close()
          setToast(changed ? t('kekSaved') : t('kekUpdated'))
          void load()
        }}
      />

      <Snackbar open={Boolean(toast)} autoHideDuration={4000} onClose={() => setToast(null)} message={toast ?? ''} />
    </Card>
  )
}
