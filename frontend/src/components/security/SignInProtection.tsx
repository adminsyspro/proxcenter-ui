'use client'

// Sign-in protection, on the Users page: the lock of an account shows on its
// row, with a button to lift it, and the two thresholds sit behind one icon.
// Same policy row and same routes as the Login policy card of the Compliance
// page (Enterprise); this is the place every edition has.

import { useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Tooltip,
  Typography,
} from '@mui/material'

import NumericTextField from '@/components/ui/NumericTextField'
import { useToast } from '@/contexts/ToastContext'
import { useSWRFetch } from '@/hooks/useSWRFetch'

export interface AccountLock {
  kind: string
  key: string
  lockedUntil: string
  failedCount?: number
}

const LOCKS_URL = '/api/v1/compliance/login-lockouts'
const POLICIES_URL = '/api/v1/compliance/policies'

/** Accounts locked right now, by lower-cased sign-in identifier. */
export function useAccountLocks(enabled: boolean) {
  const { data, mutate } = useSWRFetch(enabled ? LOCKS_URL : null, { revalidateOnMount: true, revalidateOnFocus: true, refreshInterval: 30_000 })
  const locks = useMemo(() => {
    const map = new Map<string, AccountLock>()
    for (const lock of (data?.data ?? []) as AccountLock[]) {
      if (lock.kind === 'account') map.set(String(lock.key).toLowerCase(), lock)
    }

    return map
  }, [data])

  return { locks, refresh: mutate }
}

/** Status cell of a locked account: until when, and the button that lifts it. */
export function AccountLockCell({ lock, onUnlocked }: { lock: AccountLock; onUnlocked: () => void }) {
  const t = useTranslations('signInProtection')
  const locale = useLocale()
  const { showToast } = useToast()
  const [busy, setBusy] = useState(false)
  const until = new Date(lock.lockedUntil)
  const time = Number.isNaN(until.getTime()) ? lock.lockedUntil : until.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })

  const unlock = async () => {
    setBusy(true)
    try {
      const res = await fetch(`${LOCKS_URL}?kind=account&key=${encodeURIComponent(lock.key)}`, { method: 'DELETE' })
      // 404: the lock expired in the meantime, the account is free either way.
      if (!res.ok && res.status !== 404) {
        const json = await res.json().catch(() => null)
        throw new Error(json?.error || `HTTP ${res.status}`)
      }
      showToast(t('unlocked', { account: lock.key }), 'success')
      onUnlocked()
    } catch (e: any) {
      showToast(t('unlockFailed', { error: e?.message || String(e) }), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
      <Chip
        size='small'
        color='warning'
        variant='outlined'
        icon={<i className='ri-lock-line' style={{ fontSize: 14 }} />}
        label={t('lockedUntil', { time })}
      />
      <Tooltip title={t('unlock')}>
        <span>
          <IconButton size='small' aria-label={t('unlock')} onClick={unlock} disabled={busy}>
            {busy ? <CircularProgress size={14} /> : <i className='ri-lock-unlock-line' />}
          </IconButton>
        </span>
      </Tooltip>
    </Box>
  )
}

/** The settings icon at the top right of the Users card, and the dialog it opens. */
export function SignInProtectionButton() {
  const t = useTranslations('signInProtection')
  const tc = useTranslations('common')
  const { showToast } = useToast()
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [maxAttempts, setMaxAttempts] = useState(5)
  const [minutes, setMinutes] = useState(15)

  const openDialog = async () => {
    setOpen(true)
    setError(null)
    setLoading(true)
    try {
      const res = await fetch(POLICIES_URL, { cache: 'no-store' })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
      setMaxAttempts(Number(json?.data?.login_max_failed_attempts ?? 5))
      setMinutes(Number(json?.data?.login_lockout_duration_minutes ?? 15))
    } catch (e: any) {
      setError(t('loadFailed', { error: e?.message || String(e) }))
    } finally {
      setLoading(false)
    }
  }

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const res = await fetch(POLICIES_URL, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login_max_failed_attempts: maxAttempts, login_lockout_duration_minutes: minutes }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
      showToast(t('saved'), 'success')
      setOpen(false)
    } catch (e: any) {
      setError(t('saveFailed', { error: e?.message || String(e) }))
    } finally {
      setSaving(false)
    }
  }

  const off = maxAttempts === 0 || minutes === 0

  return (
    <>
      <Tooltip title={t('button')}>
        <IconButton size='small' aria-label={t('button')} onClick={openDialog}>
          <i className='ri-settings-3-line' />
        </IconButton>
      </Tooltip>
      <Dialog open={open} onClose={() => !saving && setOpen(false)} maxWidth='xs' fullWidth>
        <DialogTitle>{t('title')}</DialogTitle>
        <DialogContent>
          {loading ? (
            <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: 180 }}>
              <CircularProgress size={28} />
            </Box>
          ) : (
            // The theme's spacing unit is 0.25rem: 5 is 20px between the fields.
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 5, pt: 1 }}>
              <Typography variant='body2' sx={{ color: 'text.secondary', mb: 1 }}>{t('intro')}</Typography>
              <NumericTextField
                type='number'
                size='small'
                fullWidth
                label={t('maxAttempts')}
                helperText={t('maxAttemptsHelp')}
                value={maxAttempts}
                onChange={setMaxAttempts}
                fallback={0}
                min={0}
                slotProps={{ htmlInput: { min: 0 } }}
              />
              <NumericTextField
                type='number'
                size='small'
                fullWidth
                label={t('duration')}
                helperText={t('durationHelp')}
                value={minutes}
                onChange={setMinutes}
                fallback={15}
                min={0}
                slotProps={{ htmlInput: { min: 0 } }}
              />
              {off && <Alert severity='warning'>{t('offWarning')}</Alert>}
              {error && <Alert severity='error'>{error}</Alert>}
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(false)} disabled={saving}>{tc('cancel')}</Button>
          <Button variant='contained' onClick={save} disabled={loading || saving}>
            {saving ? tc('saving') : tc('save')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
