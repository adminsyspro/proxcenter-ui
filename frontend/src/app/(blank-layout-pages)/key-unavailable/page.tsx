'use client'

import { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'

import { Alert, Box, Button, CircularProgress, Link, Stack, TextField, Typography } from '@mui/material'

// Shown by proxy.ts while the data keys cannot be loaded (roadmap#311): the
// key-encrypting key is missing or its provider cannot be reached. The cause
// is in the server log, never on this page. The recovery key is entered here:
// without the keys the settings pages cannot load, and signing in may need
// sealed secrets itself, so the route takes the recovery key without a
// session while the keys are unavailable.

type Outcome = 'recovered' | 'recoveredPending' | 'signIn' | 'invalid' | 'tooMany' | 'failed'

const OPEN_AFTER_MS = 4_000
// On a node address of an HA install, /home goes to the VIP, which comes back
// with the orchestrators (Docker restarts them within a minute).
const VIP_POLL_MS = 2_000
const VIP_WAIT_MAX_MS = 120_000
const RECOVER_URL = '/api/v1/settings/encryption/recover'
const SIGN_IN_URL = `/login?callbackUrl=${encodeURIComponent('/key-unavailable')}`

async function recover(recoveryKey: string): Promise<{ outcome: Outcome; opensOnVip?: boolean; kekReset?: boolean }> {
  try {
    const res = await fetch(RECOVER_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recoveryKey }) })
    if (res.ok) {
      const body = await res.json().catch(() => null) as { data?: { available?: boolean; opensOnVip?: boolean; kekReset?: boolean } } | null
      return { outcome: body?.data?.available === false ? 'recoveredPending' : 'recovered', opensOnVip: body?.data?.opensOnVip === true, kekReset: body?.data?.kekReset === true }
    }
    if (res.status === 401 || res.status === 403) return { outcome: 'signIn' }
    if (res.status === 400) return { outcome: 'invalid' }
    if (res.status === 429) return { outcome: 'tooMany' }
    return { outcome: 'failed' }
  } catch {
    return { outcome: 'failed' }
  }
}

/** This server redirects to the VIP only once something answers there. */
async function vipAnswers(): Promise<boolean> {
  try {
    const res = await fetch('/login', { redirect: 'manual', cache: 'no-store' })
    return res.type === 'opaqueredirect'
  } catch {
    return false
  }
}

// A full load, not a client navigation: the proxy decides again whether the keys are back.
// eslint-disable-next-line @next/next/no-location-assign-relative-destination
const openProxCenter = () => window.location.assign('/home')

export default function KeyUnavailablePage() {
  const t = useTranslations('keyUnavailable')
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [opensOnVip, setOpensOnVip] = useState(false)
  const [kekReset, setKekReset] = useState(false)

  // The keys are back on this server: the page says so and opens ProxCenter
  // (the stored certificate comes back with them).
  const back = outcome === 'recovered'

  // Opened by itself a few seconds later, or once the VIP answers; the button goes there at once.
  useEffect(() => {
    if (!back) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = Date.now() + VIP_WAIT_MAX_MS
    const poll = async () => {
      if (await vipAnswers() || Date.now() >= deadline) {
        if (!stopped) openProxCenter()
      } else if (!stopped) timer = setTimeout(() => void poll(), VIP_POLL_MS)
    }
    timer = opensOnVip ? setTimeout(() => void poll(), VIP_POLL_MS) : setTimeout(openProxCenter, OPEN_AFTER_MS)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [back, opensOnVip])

  async function submit() {
    setBusy(true)
    const result = await recover(value.trim())
    setOpensOnVip(result.opensOnVip === true)
    setKekReset(result.kekReset === true)
    setOutcome(result.outcome)
    setBusy(false)
  }

  return (
    <Box
      sx={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 2,
        px: 3,
        textAlign: 'center',
      }}
    >
      <i className={back ? 'ri-lock-unlock-line' : 'ri-lock-2-line'} style={{ fontSize: 40, opacity: 0.7 }} />
      <Typography variant='h5' component='h1'>
        {back ? t('recoveredTitle') : t('title')}
      </Typography>
      {!back && (
        <Typography variant='body1' sx={{ opacity: 0.8, maxWidth: 560 }}>
          {t('body')}
        </Typography>
      )}
      {back && <Alert severity='success' sx={{ maxWidth: 560 }}>{t('recovered')}</Alert>}
      {kekReset && <Alert severity='info' sx={{ maxWidth: 560 }}>{t('kekReset')}</Alert>}
      {back && opensOnVip && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <CircularProgress size={14} thickness={5} aria-label={t('opening')} />
          <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('opening')}</Typography>
        </Box>
      )}
      <Box sx={{ display: 'flex', gap: 1 }}>
        <Button variant={back ? 'contained' : 'outlined'} size='small' onClick={openProxCenter}>
          {back ? t('open') : t('retry')}
        </Button>
        {!open && !back && (
          <Button size='small' onClick={() => setOpen(true)}>
            {t('recover')}
          </Button>
        )}
      </Box>
      {open && outcome !== 'recovered' && outcome !== 'recoveredPending' && (
        <Stack direction='row' spacing={1} sx={{ width: '100%', maxWidth: 560, alignItems: 'stretch' }}>
          <TextField
            label={t('recoverField')} value={value} onChange={e => setValue(e.target.value)}
            size='small' fullWidth autoComplete='off' type='password'
            slotProps={{ htmlInput: { spellCheck: false, style: { fontFamily: 'monospace' } } }}
          />
          <Button variant='contained' size='small' disabled={busy || !value.trim()} onClick={() => void submit()}>
            {t('recoverConfirm')}
          </Button>
        </Stack>
      )}
      {outcome === 'recoveredPending' && <Alert severity='warning' sx={{ maxWidth: 560 }}>{t('recoveredPending')}</Alert>}
      {outcome === 'tooMany' && <Alert severity='error' sx={{ maxWidth: 560 }}>{t('tooMany')}</Alert>}
      {outcome === 'signIn' && (
        <Alert severity='warning' sx={{ maxWidth: 560 }}>
          {t('signIn')} <Link href={SIGN_IN_URL}>{t('signInLink')}</Link>
        </Alert>
      )}
      {outcome === 'invalid' && <Alert severity='error' sx={{ maxWidth: 560 }}>{t('invalid')}</Alert>}
      {outcome === 'failed' && <Alert severity='error' sx={{ maxWidth: 560 }}>{t('failed')}</Alert>}
    </Box>
  )
}
