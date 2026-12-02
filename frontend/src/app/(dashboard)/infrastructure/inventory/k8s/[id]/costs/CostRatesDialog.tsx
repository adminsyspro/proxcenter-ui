'use client'
import { useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, InputAdornment, MenuItem, Select,
  TextField, ToggleButton, ToggleButtonGroup, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { CURRENCIES, DEFAULT_CPU_SHARE, ratesFromServer, type Currency, type HostCapacity, type SavedRates, type ServerBasis } from '@/lib/k8s/costs/rates'
import { Line } from '../SummaryLine'
import { formatRate, parseDecimal, toInput } from './costsUi'
import K8sSpinner from '@/components/k8s/K8sSpinner'

type Mode = 'direct' | 'server'
const LABEL_WIDTH = 230
const FIELD_SX = { width: 220 } as const

interface Form {
  mode: Mode
  currency: Currency
  cpu: string
  ram: string
  storage: string
  serverMonthly: string
  cpuSharePct: string
  vcpus: string
  ramGib: string
  storageMonthly: string
  storageGib: string
}

function initialForm(saved: SavedRates | null, capacity: HostCapacity | null, locale: string): Form {
  const s = (v: number | undefined) => (v === undefined ? '' : toInput(v, locale))
  const b = saved?.basis
  return {
    mode: b || !saved ? 'server' : 'direct',
    currency: saved?.currency ?? 'EUR',
    cpu: s(saved?.cpu),
    ram: s(saved?.ram),
    storage: s(saved?.storage),
    serverMonthly: s(b?.serverMonthly),
    cpuSharePct: s(Math.round((b?.cpuShare ?? DEFAULT_CPU_SHARE) * 100)),
    vcpus: s(b?.vcpus ?? capacity?.vcpus),
    ramGib: s(b?.ramGib ?? capacity?.ramGib),
    storageMonthly: s(b?.storageMonthly),
    storageGib: s(b?.storageGib),
  }
}

/** The server inputs as numbers, or null while one required value is missing or invalid. */
export function basisOf(f: Pick<Form, 'serverMonthly' | 'cpuSharePct' | 'vcpus' | 'ramGib' | 'storageMonthly' | 'storageGib'>): ServerBasis | null {
  const serverMonthly = parseDecimal(f.serverMonthly)
  const pct = parseDecimal(f.cpuSharePct)
  const vcpus = parseDecimal(f.vcpus)
  const ramGib = parseDecimal(f.ramGib)
  if (!serverMonthly || serverMonthly <= 0 || pct === null || pct < 0 || pct > 100 || !vcpus || vcpus <= 0 || !ramGib || ramGib <= 0) return null
  const basis: ServerBasis = { serverMonthly, cpuShare: pct / 100, vcpus, ramGib }
  const storageMonthly = parseDecimal(f.storageMonthly)
  const storageGib = parseDecimal(f.storageGib)
  if (storageMonthly !== null && storageMonthly >= 0 && storageGib !== null && storageGib > 0) {
    basis.storageMonthly = storageMonthly
    basis.storageGib = storageGib
  }
  return basis
}

/** ProxCenter's prices for the cluster: entered directly, or worked out from what a server costs a month. */
export function CostRatesDialog({ clusterId, onClose, onSaved }: { clusterId: string; onClose: () => void; onSaved: () => void }) {
  const t = useTranslations('kubernetes.costs.rates')
  const tc = useTranslations('common')
  const locale = useLocale()
  const [loaded, setLoaded] = useState<{ saved: SavedRates | null; capacity: HostCapacity | null } | null>(null)
  const [form, setForm] = useState<Form | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const base = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/costs/rates`

  useEffect(() => {
    const ac = new AbortController()
    fetch(base, { signal: ac.signal })
      .then(async res => {
        const body = res.ok ? await res.json().catch(() => null) : null
        const next = { saved: body?.rates ?? null, capacity: body?.capacity ?? null }
        setLoaded(next)
        setForm(initialForm(next.saved, next.capacity, locale))
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setError('load') })
    return () => ac.abort()
  }, [base, locale])

  const set = (k: keyof Form) => (v: string) => setForm(f => (f ? { ...f, [k]: v } : f))
  const basis = useMemo(() => (form && form.mode === 'server' ? basisOf(form) : null), [form])
  const derived = basis ? ratesFromServer(basis) : null
  const direct = form && form.mode === 'direct'
    ? { cpu: parseDecimal(form.cpu), ram: parseDecimal(form.ram), storage: parseDecimal(form.storage) ?? 0 }
    : null
  const directValid = !!direct && direct.cpu !== null && direct.ram !== null && direct.cpu >= 0 && direct.ram >= 0 && direct.storage >= 0 && (direct.cpu > 0 || direct.ram > 0)
  const valid = form?.mode === 'server' ? !!basis : directValid

  const send = async (method: 'PUT' | 'DELETE') => {
    if (!form) return
    setBusy(true)
    setError(null)
    const payload = form.mode === 'server' ? { currency: form.currency, basis } : { currency: form.currency, ...direct }
    const body = method === 'PUT' ? JSON.stringify(payload) : undefined
    const res = await fetch(base, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body }).catch(() => null)
    setBusy(false)
    if (!res?.ok) { setError('save'); return }
    onSaved()
    onClose()
  }

  const money = (icon: string, label: string, k: keyof Form, unit: string, optional = false) => (
    <Line icon={icon} label={label} labelWidth={LABEL_WIDTH}>
      <TextField
        size="small"
        value={form?.[k] ?? ''}
        onChange={e => set(k)(e.target.value)}
        placeholder={optional ? t('optional') : undefined}
        sx={FIELD_SX}
        slotProps={{ input: { endAdornment: <InputAdornment position="end">{unit}</InputAdornment> }, htmlInput: { inputMode: 'decimal', 'aria-label': label } }}
      />
    </Line>
  )
  const cur = form?.currency ?? 'EUR'

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className="ri-price-tag-3-line" />
        {t('title')}
      </DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        {!form && !error && <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><K8sSpinner size={22} /></Box>}
        {form && (
          <>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{t('intro')}</Typography>
            <Line icon="ri-equalizer-line" label={t('mode.label')} labelWidth={LABEL_WIDTH}>
              <ToggleButtonGroup size="small" exclusive value={form.mode} onChange={(_, v) => v && set('mode')(v)}>
                <ToggleButton value="server">{t('mode.server')}</ToggleButton>
                <ToggleButton value="direct">{t('mode.direct')}</ToggleButton>
              </ToggleButtonGroup>
            </Line>
            <Line icon="ri-exchange-line" label={t('currency')} labelWidth={LABEL_WIDTH}>
              <Select size="small" value={form.currency} onChange={e => set('currency')(e.target.value)} sx={FIELD_SX} inputProps={{ 'aria-label': t('currency') }}>
                {CURRENCIES.map(c => <MenuItem key={c} value={c}>{c}</MenuItem>)}
              </Select>
            </Line>

            {form.mode === 'direct' && (
              <>
                {money('ri-cpu-line', t('cpu'), 'cpu', `${cur} / vCPU·h`)}
                {money('ri-ram-line', t('ram'), 'ram', `${cur} / GiB·h`)}
                {money('ri-hard-drive-3-line', t('storage'), 'storage', `${cur} / GiB·h`, true)}
              </>
            )}

            {form.mode === 'server' && (
              <>
                {money('ri-server-line', t('serverMonthly'), 'serverMonthly', `${cur} / ${t('month')}`)}
                {money('ri-pie-chart-2-line', t('cpuShare'), 'cpuSharePct', '%')}
                {money('ri-cpu-line', t('vcpus'), 'vcpus', 'vCPU')}
                {money('ri-ram-line', t('ramGib'), 'ramGib', 'GiB')}
                {money('ri-hard-drive-3-line', t('storageMonthly'), 'storageMonthly', `${cur} / ${t('month')}`, true)}
                {money('ri-database-2-line', t('storageGib'), 'storageGib', 'GiB', true)}
                {loaded?.capacity && !loaded.saved?.basis && (
                  <Typography variant="caption" color="text.secondary">{t('prefilled', { hosts: loaded.capacity.hosts })}</Typography>
                )}
                <Alert severity={derived ? 'info' : 'warning'} sx={{ mt: 1 }}>
                  {derived
                    ? t('derived', {
                      cpu: formatRate(derived.cpu, locale),
                      ram: formatRate(derived.ram, locale),
                      storage: formatRate(derived.storage, locale),
                      currency: cur,
                    })
                    : t('incomplete')}
                </Alert>
              </>
            )}
            <Typography variant="caption" color="text.secondary" sx={{ mt: 1 }}>{t('appliedTo')}</Typography>
            {loaded?.saved?.updatedBy && (
              <Typography variant="caption" color="text.secondary">
                {t('lastChange', { who: loaded.saved.updatedBy, when: new Date(loaded.saved.updatedAt ?? '').toLocaleString(locale) })}
              </Typography>
            )}
          </>
        )}
        {error && <Alert severity="error" sx={{ mt: 1 }}>{t(`error.${error}`)}</Alert>}
      </DialogContent>
      <DialogActions>
        {loaded?.saved && (
          <Button color="inherit" disabled={busy} onClick={() => void send('DELETE')} sx={{ mr: 'auto' }}>{t('reset')}</Button>
        )}
        <Button onClick={onClose} disabled={busy}>{tc('cancel')}</Button>
        <Button variant="contained" disabled={!valid || busy} onClick={() => void send('PUT')}>{tc('save')}</Button>
      </DialogActions>
    </Dialog>
  )
}
