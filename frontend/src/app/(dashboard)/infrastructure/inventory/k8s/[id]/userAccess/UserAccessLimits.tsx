'use client'
import { useEffect, useState } from 'react'
import { Alert, Autocomplete, Box, Button, IconButton, MenuItem, Select, TextField, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sLoading from '@/components/k8s/K8sLoading'
import type { AccessLimit } from '@/lib/k8s/userAccess/plan'
import type { LimitRecord } from '@/lib/k8s/userAccess/service'

interface Candidate { id: string; email: string; name: string | null }

const LIMITS: AccessLimit[] = ['read', 'none']
const ROW_SX = { display: 'flex', alignItems: 'center', gap: 1.25, minHeight: 36 } as const
const label = (u: { email: string; name: string | null }) => (u.name ? `${u.name} (${u.email})` : u.email)

/**
 * The ceilings an administrator of the cluster puts on some users'
 * kubeconfigs, below their rights: one row per limited user, its ceiling in
 * a select, a bin to take it off; and a form to limit one more.
 */
export function UserAccessLimits({ base, onChanged }: { base: string; onChanged: () => void }) {
  const t = useTranslations('kubernetes.userAccess.limits')
  const [limits, setLimits] = useState<LimitRecord[] | null>(null)
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [adding, setAdding] = useState(false)
  const [user, setUser] = useState<Candidate | null>(null)
  const [limit, setLimit] = useState<AccessLimit>('read')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let cancelled = false
    fetch(`${base}/limits`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: { limits: LimitRecord[]; candidates: Candidate[] }) => {
        if (cancelled) return
        setLimits(d.limits ?? [])
        setCandidates(d.candidates ?? [])
      })
      .catch(() => { if (!cancelled) { setLimits([]); setError(t('error.load')) } })
    return () => { cancelled = true }
  }, [base, tick, t])

  const save = async (userId: string, value: AccessLimit | null) => {
    setBusy(true)
    setError(null)
    const res = await fetch(`${base}/limits`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId, limit: value }),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setBusy(false)
    if (!res?.ok) { setError(t('error.save')); return false }
    if (body?.pending) setError(t('error.pending'))
    setTick(n => n + 1)
    onChanged()
    return true
  }

  const add = async () => {
    if (!user) return
    if (await save(user.id, limit)) { setAdding(false); setUser(null); setLimit('read') }
  }

  const limited = new Set((limits ?? []).map(l => l.userId))
  const options = candidates.filter(c => !limited.has(c.id))

  return (
    <Box data-testid='access-limits'>
      <Typography variant='body2' color='text.secondary' sx={{ mt: 1.5, mb: 0.5 }}>{t('title')}</Typography>
      {limits === null ? <K8sLoading minHeight={60} /> : limits.map(l => (
        <Box key={l.userId} sx={ROW_SX} data-testid='limit-row'>
          <i className='ri-user-line' style={{ fontSize: 16, opacity: 0.8 }} />
          <Typography variant='body2' noWrap sx={{ flex: 1, minWidth: 0 }} title={label({ email: l.userEmail, name: l.userName })}>{l.userEmail}</Typography>
          <Select
            size='small' value={l.limit} disabled={busy} sx={{ ...SMALL_SELECT_SX, minWidth: 140 }}
            onChange={e => { void save(l.userId, e.target.value as AccessLimit) }}
            inputProps={{ 'aria-label': t('limitOf', { user: l.userEmail }) }}
          >
            {LIMITS.map(v => <MenuItem key={v} value={v}>{t(`value.${v}`)}</MenuItem>)}
          </Select>
          <Tooltip title={t('remove')}>
            <span>
              <IconButton size='small' aria-label={t('remove')} disabled={busy} onClick={() => { void save(l.userId, null) }}>
                <i className='ri-delete-bin-line' style={{ fontSize: 17 }} />
              </IconButton>
            </span>
          </Tooltip>
        </Box>
      ))}
      {adding ? (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, mt: 1 }} data-testid='limit-form'>
          <Autocomplete
            size='small' options={options} value={user} onChange={(_, v) => setUser(v)} disabled={busy}
            getOptionLabel={(u: Candidate) => label(u)} isOptionEqualToValue={(a: Candidate, b: Candidate) => a.id === b.id} noOptionsText={t('noCandidate')}
            renderInput={params => <TextField {...params} placeholder={t('user')} slotProps={{ htmlInput: { ...params.inputProps, 'aria-label': t('user') } }} />}
          />
          <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
            <Select
              size='small' value={limit} disabled={busy} sx={{ ...SMALL_SELECT_SX, minWidth: 140 }}
              onChange={e => setLimit(e.target.value as AccessLimit)} inputProps={{ 'aria-label': t('limit') }}
            >
              {LIMITS.map(v => <MenuItem key={v} value={v}>{t(`value.${v}`)}</MenuItem>)}
            </Select>
            <Box sx={{ flex: 1 }} />
            <Button size='small' onClick={() => { setAdding(false); setUser(null) }} disabled={busy}>{t('cancel')}</Button>
            <Button size='small' variant='contained' onClick={() => { void add() }} disabled={busy || !user}>{t('apply')}</Button>
          </Box>
        </Box>
      ) : (
        <Button size='small' startIcon={<i className='ri-add-line' />} onClick={() => setAdding(true)} disabled={busy || limits === null} sx={{ mt: 0.5 }}>
          {t('add')}
        </Button>
      )}
      <Typography variant='caption' color='text.secondary' component='div' sx={{ mt: 0.5 }}>{t('help')}</Typography>
      {error && <Alert severity='error' sx={{ mt: 1 }} onClose={() => setError(null)}>{error}</Alert>}
    </Box>
  )
}
