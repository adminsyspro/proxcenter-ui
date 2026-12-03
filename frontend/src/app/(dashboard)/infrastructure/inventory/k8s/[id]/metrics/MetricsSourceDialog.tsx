'use client'
import { useEffect, useState } from 'react'
import {
  Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, MenuItem, Radio, RadioGroup, TextField, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import type { MetricsSourceMode, MetricsSourceView } from '@/lib/k8s/metrics/sourceRepo'
import { tokenReusable } from '@/lib/k8s/metrics/origin'

interface Candidate { namespace: string; name: string; port: number }
const OTHER = '__other'
const keyOf = (c: { namespace?: string; name?: string; port?: number }) => `${c.namespace}/${c.name}:${c.port}`

/** The stored service when it is one of the candidates, else the typed fields; the first candidate for a new choice. */
function initialPick(stored: string, candidates: Candidate[]): string {
  if (stored) return candidates.some(c => keyOf(c) === stored) ? stored : OTHER
  return candidates[0] ? keyOf(candidates[0]) : OTHER
}

type Outcome = { tone: 'success' | 'warning' | 'error'; text: string } | null

/**
 * Where the cluster's metrics are read: automatic, one of the cluster's
 * Prometheus services, or an external Prometheus with its token (an empty
 * token field keeps the stored one). Test tries what is typed before saving.
 */
export function MetricsSourceDialog({ open, clusterId, onClose, onSaved }: {
  open: boolean
  clusterId: string
  onClose: () => void
  onSaved: (source: MetricsSourceView) => void
}) {
  const t = useTranslations('kubernetes.metrics')
  const locale = useLocale()
  const base = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/metrics/source`
  const [loaded, setLoaded] = useState<{ source: MetricsSourceView; candidates: Candidate[] } | null>(null)
  const [mode, setMode] = useState<MetricsSourceMode>('auto')
  const [pick, setPick] = useState('')
  const [svc, setSvc] = useState({ namespace: '', name: '', port: '9090' })
  const [url, setUrl] = useState('')
  const [token, setToken] = useState('')
  const [clearToken, setClearToken] = useState(false)
  const [ca, setCa] = useState('')
  const [insecure, setInsecure] = useState(false)
  const [matchers, setMatchers] = useState('')
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<Outcome>(null)

  useEffect(() => {
    if (!open) return
    // Mounted on opening: the form starts empty, then takes the stored source.
    const ac = new AbortController()
    fetch(base, { signal: ac.signal })
      .then(r => r.json())
      .then((body: { source: MetricsSourceView; candidates: Candidate[] }) => {
        const s = body.source
        const candidates = body.candidates ?? []
        setLoaded({ source: s, candidates })
        setMode(s.mode)
        const stored = s.mode === 'service' ? keyOf({ namespace: s.serviceNamespace, name: s.serviceName, port: s.servicePort }) : ''
        setPick(initialPick(stored, candidates))
        setSvc({ namespace: s.serviceNamespace ?? '', name: s.serviceName ?? '', port: String(s.servicePort ?? 9090) })
        setUrl(s.externalUrl ?? '')
        setToken('')
        setClearToken(false)
        setCa(s.caDataPem ?? '')
        setInsecure(s.insecureSkipTlsVerify)
        setMatchers(s.matchers ?? '')
      })
      .catch(() => { if (!ac.signal.aborted) setOutcome({ tone: 'error', text: t('error.generic') }) })
    return () => ac.abort()
  }, [open, base, t])

  function body(): Record<string, unknown> {
    const b: Record<string, unknown> = { mode, ...(matchers.trim() ? { matchers: matchers.trim() } : {}) }
    if (mode === 'service') {
      const c = loaded?.candidates.find(x => keyOf(x) === pick)
      Object.assign(b, c ? { serviceNamespace: c.namespace, serviceName: c.name, servicePort: c.port } : { serviceNamespace: svc.namespace.trim(), serviceName: svc.name.trim(), servicePort: Number(svc.port) })
    }
    if (mode === 'external') {
      Object.assign(b, { externalUrl: url.trim(), insecureSkipTlsVerify: insecure, ...(ca.trim() ? { caDataPem: ca.trim() } : {}), ...(token ? { token } : {}), ...(clearToken ? { clearToken: true } : {}) })
    }
    return b
  }

  const refusal = (code: unknown) => (typeof code === 'string' && code.startsWith('invalid_') ? t('source.invalid', { field: t(`source.field.${code}`) }) : t('source.saveError'))

  async function test() {
    setBusy(true)
    setOutcome(null)
    try {
      const r = await fetch(`${base}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body()) })
      const res = await r.json().catch(() => null)
      if (!r.ok) setOutcome({ tone: 'error', text: refusal(res?.error) })
      else if (res?.ok && res.series > 0) setOutcome({ tone: 'success', text: t('source.tested', { count: res.series }) })
      else if (res?.ok) setOutcome({ tone: 'warning', text: t('error.no_cadvisor') })
      else setOutcome({ tone: 'error', text: t(`error.${res?.error ?? 'generic'}`) })
    } catch {
      setOutcome({ tone: 'error', text: t('error.generic') })
    } finally {
      setBusy(false)
    }
  }

  async function save() {
    setBusy(true)
    setOutcome(null)
    try {
      const reset = mode === 'auto' && !matchers.trim()
      const r = await fetch(base, reset ? { method: 'DELETE' } : { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body()) })
      const res = await r.json().catch(() => null)
      if (!r.ok || !res?.source) setOutcome({ tone: 'error', text: refusal(res?.error) })
      else onSaved(res.source)
    } catch {
      setOutcome({ tone: 'error', text: t('source.saveError') })
    } finally {
      setBusy(false)
    }
  }

  const s = loaded?.source
  // The stored token follows the address and TLS settings it was given for, never weaker ones.
  const keepsToken = !!s?.hasToken && tokenReusable(s, { externalUrl: url.trim(), caDataPem: ca, insecureSkipTlsVerify: insecure })
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className="ri-line-chart-line" />
        {t('source.title')}
      </DialogTitle>
      <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
        {!loaded && !outcome && <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><K8sSpinner /></Box>}
        {loaded && (
          <>
            <RadioGroup value={mode} onChange={e => { setMode(e.target.value as MetricsSourceMode); setOutcome(null) }}>
              {(['auto', 'service', 'external'] as const).map(m => (
                <FormControlLabel key={m} value={m} control={<Radio size="small" />} label={t(`source.mode.${m}`)} />
              ))}
            </RadioGroup>

            {mode === 'service' && (
              <>
                {loaded.candidates.length === 0 && <Typography variant="caption" color="text.secondary">{t('source.noCandidates')}</Typography>}
                <TextField select size="small" fullWidth label={t('source.service')} value={pick} onChange={e => setPick(e.target.value)} sx={SMALL_SELECT_SX}>
                  {loaded.candidates.map(c => <MenuItem key={keyOf(c)} value={keyOf(c)}>{keyOf(c)}</MenuItem>)}
                  <MenuItem value={OTHER}>{t('source.other')}</MenuItem>
                </TextField>
                {pick === OTHER && (
                  <>
                    <TextField size="small" fullWidth label={t('source.namespace')} value={svc.namespace} onChange={e => setSvc({ ...svc, namespace: e.target.value })} />
                    <TextField size="small" fullWidth label={t('source.name')} value={svc.name} onChange={e => setSvc({ ...svc, name: e.target.value })} />
                    <TextField size="small" fullWidth type="number" label={t('source.port')} value={svc.port} onChange={e => setSvc({ ...svc, port: e.target.value })} />
                  </>
                )}
              </>
            )}

            {mode === 'external' && (
              <>
                <TextField size="small" fullWidth label={t('source.url')} value={url} onChange={e => setUrl(e.target.value)} placeholder="https://prometheus.example.com" />
                <TextField
                  size="small"
                  fullWidth
                  type="password"
                  autoComplete="new-password"
                  label={t('source.token')}
                  value={token}
                  disabled={clearToken}
                  onChange={e => setToken(e.target.value)}
                  placeholder={keepsToken ? t('source.tokenKept') : undefined}
                  slotProps={{ inputLabel: { shrink: keepsToken ? true : undefined } }}
                />
                {keepsToken && (
                  <FormControlLabel control={<Checkbox size="small" checked={clearToken} onChange={e => setClearToken(e.target.checked)} />} label={t('source.clearToken')} />
                )}
                <TextField size="small" fullWidth multiline minRows={3} label={t('source.ca')} value={ca} onChange={e => setCa(e.target.value)} slotProps={{ htmlInput: { style: { fontFamily: 'monospace', fontSize: '0.75rem' } } }} />
                <FormControlLabel control={<Checkbox size="small" checked={insecure} onChange={e => setInsecure(e.target.checked)} />} label={t('source.insecure')} />
              </>
            )}

            <TextField size="small" fullWidth label={t('source.matchers')} value={matchers} onChange={e => setMatchers(e.target.value)} helperText={t('source.matchersHelp')} slotProps={{ htmlInput: { style: { fontFamily: 'monospace' } } }} />

            {s?.updatedBy && s.updatedAt && (
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                {t('source.updated', { by: s.updatedBy, at: new Date(s.updatedAt).toLocaleString(locale) })}
              </Typography>
            )}
          </>
        )}
        {outcome && <Alert severity={outcome.tone}>{outcome.text}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('source.cancel')}</Button>
        <Button variant="outlined" onClick={test} disabled={busy || !loaded}>{t('source.test')}</Button>
        <Button variant="contained" onClick={save} disabled={busy || !loaded}>{t('source.save')}</Button>
      </DialogActions>
    </Dialog>
  )
}
