'use client'
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import {
  Alert, Box, Button, Card, CardContent, InputAdornment, MenuItem, Select, Stack, Switch, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { ProvisionSettings, ProvisionTuning } from '@/lib/k8s/provisionOrchestrator'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'
import { useToast } from '@/contexts/ToastContext'
import { MONITORING_BOUNDS, validMonitoringSettings, type MonitoringSettings } from '@/lib/k8s/monitoringSettings'

const API = '/api/v1/k8s/settings'
/** Label column: every control starts at the same place. */
const LABEL_WIDTH = 240
/** Width of the three controls. */
const CONTROL_WIDTH = 130
const KNOWN_ERRORS = ['load', 'invalid_settings', 'unavailable', 'generic'] as const

type Form = { parallelism: string; applyTimeoutMinutes: string; destroyTimeoutMinutes: string }

const toForm = (t: ProvisionTuning): Form => ({
  parallelism: String(t.parallelism),
  applyTimeoutMinutes: String(t.applyTimeoutMinutes),
  destroyTimeoutMinutes: String(t.destroyTimeoutMinutes),
})

function Row({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minHeight: 40 }}>
      <Typography variant='body2' sx={{ width: LABEL_WIDTH, flexShrink: 0 }}>{label}</Typography>
      <Box sx={{ width: CONTROL_WIDTH, flexShrink: 0 }}>{children}</Box>
      <Typography variant='caption' sx={{ color: 'text.secondary', minWidth: 0 }}>{hint}</Typography>
    </Box>
  )
}

/** What a section tells the page: unsaved changes, and whether they can be saved. */
type SectionState = { dirty: boolean; valid: boolean }
/** Saves the section's changes (true when the server took them), or puts back the saved values. */
type SectionHandle = { save: () => Promise<boolean>; reset: () => void }
type SectionProps = { ref: Ref<SectionHandle>; onState: (s: SectionState) => void }

/** Keeps the page told of the section's state and gives it the section's save and reset. */
function useSection({ ref, onState }: SectionProps, dirty: boolean, valid: boolean, save: () => Promise<boolean>, reset: () => void) {
  useImperativeHandle(ref, () => ({ save, reset }), [save, reset])
  useEffect(() => { onState({ dirty, valid }) }, [onState, dirty, valid])
}

const putJson = (url: string, body: unknown) =>
  fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)

const POD_ACCESS_API = '/api/v1/k8s/settings/pod-access'

/** The platform switch of the pods' terminal and files. */
function PodAccessCard(props: SectionProps) {
  const t = useTranslations('settings.kubernetes.podAccess')
  const [stored, setStored] = useState<boolean | null>(null)
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    fetch(POD_ACCESS_API, { cache: 'no-store' })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (res.ok && typeof body?.enabled === 'boolean') { setStored(body.enabled); setEnabled(body.enabled) } else setError(true)
      })
      .catch(() => setError(true))
  }, [])

  const save = useCallback(async () => {
    setError(false)
    const res = await putJson(POD_ACCESS_API, { enabled })
    if (res?.ok) setStored(enabled)
    else setError(true)
    return !!res?.ok
  }, [enabled])
  const reset = useCallback(() => setEnabled(stored), [stored])
  useSection(props, enabled !== stored, true, save, reset)

  return (
    <Card variant='outlined'>
      <CardContent>
        <Stack spacing={1.5}>
          <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('title')}</Typography>
          {error && <Alert severity='error'>{t('error')}</Alert>}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minHeight: 40 }}>
            <Typography variant='body2' sx={{ width: LABEL_WIDTH, flexShrink: 0 }}>{t('label')}</Typography>
            <Box sx={{ width: CONTROL_WIDTH, flexShrink: 0 }}>
              {enabled === null
                ? !error && <K8sSpinner size={18} />
                : <Switch checked={enabled} onChange={e => setEnabled(e.target.checked)} slotProps={{ input: { 'aria-label': t('label') } }} />}
            </Box>
            <Typography variant='caption' sx={{ color: 'text.secondary', minWidth: 0 }}>{t('hint')}</Typography>
          </Box>
        </Stack>
      </CardContent>
    </Card>
  )
}

const EVENTS_API = '/api/v1/k8s/settings/events'
const MIN_RETENTION = 1
const MAX_RETENTION = 90

/** How long the orchestrator keeps the events it collects for the cluster history. */
function EventHistoryCard(props: SectionProps) {
  const t = useTranslations('settings.kubernetes.eventHistory')
  const [stored, setStored] = useState<number | null>(null)
  const [value, setValue] = useState('')
  const [error, setError] = useState(false)

  useEffect(() => {
    fetch(EVENTS_API, { cache: 'no-store' })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (res.ok && Number.isInteger(body?.retentionDays)) {
          setStored(body.retentionDays)
          setValue(String(body.retentionDays))
        } else setError(true)
      })
      .catch(() => setError(true))
  }, [])

  const days = Number(value)
  const valid = /^\d+$/.test(value) && days >= MIN_RETENTION && days <= MAX_RETENTION

  const save = useCallback(async () => {
    setError(false)
    const res = await putJson(EVENTS_API, { retentionDays: days })
    const body = res?.ok ? await res.json().catch(() => null) : null
    const ok = Number.isInteger(body?.retentionDays)
    if (ok) { setStored(body.retentionDays); setValue(String(body.retentionDays)) } else setError(true)
    return ok
  }, [days])
  const reset = useCallback(() => { if (stored !== null) setValue(String(stored)) }, [stored])
  useSection(props, stored !== null && value !== String(stored), valid, save, reset)

  return (
    <Card variant='outlined'>
      <CardContent>
        <Stack spacing={1.5}>
          <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('title')}</Typography>
          {error && <Alert severity='error'>{t('error')}</Alert>}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minHeight: 40 }}>
            <Typography variant='body2' sx={{ width: LABEL_WIDTH, flexShrink: 0 }}>{t('label')}</Typography>
            <Box sx={{ width: CONTROL_WIDTH, flexShrink: 0 }}>
              {stored === null
                ? !error && <K8sSpinner size={18} />
                : <TextField
                    size='small' type='number' value={value} error={!valid} fullWidth
                    onChange={e => setValue(e.target.value)}
                    slotProps={{
                      htmlInput: { min: MIN_RETENTION, max: MAX_RETENTION, 'aria-label': t('label') },
                      input: { endAdornment: <InputAdornment position='end'>{t('days')}</InputAdornment> },
                    }}
                  />}
            </Box>
            <Typography variant='caption' sx={{ color: 'text.secondary', minWidth: 0 }}>{t('hint', { min: MIN_RETENTION, max: MAX_RETENTION })}</Typography>
          </Box>
        </Stack>
      </CardContent>
    </Card>
  )
}

const MONITORING_API = '/api/v1/k8s/settings/monitoring'

type MonitoringForm = Omit<MonitoringSettings, 'intervalMinutes' | 'waitMinutes' | 'certWarnDays' | 'certCritDays'> & {
  intervalMinutes: string; waitMinutes: string; certWarnDays: string; certCritDays: string
}

const toMonitoringForm = (s: MonitoringSettings): MonitoringForm => ({
  ...s, intervalMinutes: String(s.intervalMinutes), waitMinutes: String(s.waitMinutes), certWarnDays: String(s.certWarnDays), certCritDays: String(s.certCritDays),
})

function fromMonitoringForm(f: MonitoringForm): MonitoringSettings {
  const n = (v: string) => (/^\d+$/.test(v) ? Number(v) : Number.NaN)
  return { ...f, intervalMinutes: n(f.intervalMinutes), waitMinutes: n(f.waitMinutes), certWarnDays: n(f.certWarnDays), certCritDays: n(f.certCritDays) }
}

/**
 * The orchestrator's sweep of every cluster (Problems tab, search) and the
 * Kubernetes alerts it raises. Provider only: another tenant gets a 404 and
 * the card stays hidden.
 */
function MonitoringCard(props: SectionProps) {
  const t = useTranslations('settings.kubernetes.monitoring')
  const [stored, setStored] = useState<MonitoringSettings | null>(null)
  const [form, setForm] = useState<MonitoringForm | null>(null)
  const [hidden, setHidden] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    fetch(MONITORING_API, { cache: 'no-store' })
      .then(async res => {
        if (res.status === 404 || res.status === 403) { setHidden(true); return }
        const body = await res.json().catch(() => null)
        if (res.ok && validMonitoringSettings(body)) { setStored(body); setForm(toMonitoringForm(body)) } else setError(true)
      })
      .catch(() => setError(true))
  }, [])

  const next = useMemo(() => (form ? fromMonitoringForm(form) : null), [form])
  const valid = !!next && validMonitoringSettings(next)
  const changed = !!next && !!stored && JSON.stringify(next) !== JSON.stringify(stored)
  const set = (patch: Partial<MonitoringForm>) => setForm(f => (f ? { ...f, ...patch } : f))

  const save = useCallback(async () => {
    if (!next) return false
    setError(false)
    const res = await putJson(MONITORING_API, next)
    const body = res?.ok ? await res.json().catch(() => null) : null
    const ok = validMonitoringSettings(body)
    if (ok) { setStored(body); setForm(toMonitoringForm(body)) } else setError(true)
    return ok
  }, [next])
  const reset = useCallback(() => { if (stored) setForm(toMonitoringForm(stored)) }, [stored])
  useSection(props, !hidden && changed, valid, save, reset)

  if (hidden) return null

  const number = (key: 'intervalMinutes' | 'waitMinutes' | 'certWarnDays' | 'certCritDays', label: string, unit: string) => {
    const [min, max] = MONITORING_BOUNDS[key]
    const v = form ? Number(form[key]) : Number.NaN
    const ok = !!form && /^\d+$/.test(form[key]) && v >= min && v <= max
    return (
      <TextField
        size='small' type='number' fullWidth value={form?.[key] ?? ''} error={!ok} onChange={e => set({ [key]: e.target.value })}
        slotProps={{ htmlInput: { min, max, 'aria-label': label }, input: { endAdornment: <InputAdornment position='end'>{unit}</InputAdornment> } }}
      />
    )
  }

  return (
    <Card variant='outlined'>
      <CardContent>
        <Stack spacing={1}>
          <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('title')}</Typography>
          {error && <Alert severity='error'>{t('error')}</Alert>}
          {!form ? (!error && <K8sLoading minHeight={100} />) : (
            <>
              <Row label={t('enabled')} hint={t('enabledHint')}>
                <Switch checked={form.enabled} onChange={e => set({ enabled: e.target.checked })} slotProps={{ input: { role: 'switch', 'aria-label': t('enabled') } }} />
              </Row>
              <Row label={t('interval')} hint={t('intervalHint', { min: MONITORING_BOUNDS.intervalMinutes[0], max: MONITORING_BOUNDS.intervalMinutes[1] })}>
                {number('intervalMinutes', t('interval'), t('minutes'))}
              </Row>
              <Row label={t('alerts')} hint={t('alertsHint')}>
                <Switch checked={form.alertsEnabled} onChange={e => set({ alertsEnabled: e.target.checked })} slotProps={{ input: { role: 'switch', 'aria-label': t('alerts') } }} />
              </Row>
              <Row label={t('minSeverity')} hint={t('minSeverityHint')}>
                <Select size='small' fullWidth value={form.minSeverity} onChange={e => set({ minSeverity: e.target.value as MonitoringSettings['minSeverity'] })} inputProps={{ 'aria-label': t('minSeverity') }} sx={SMALL_SELECT_SX}>
                  <MenuItem value='warning'>{t('warning')}</MenuItem>
                  <MenuItem value='critical'>{t('critical')}</MenuItem>
                </Select>
              </Row>
              <Row label={t('wait')} hint={t('waitHint', { min: MONITORING_BOUNDS.waitMinutes[0], max: MONITORING_BOUNDS.waitMinutes[1] })}>
                {number('waitMinutes', t('wait'), t('minutes'))}
              </Row>
              <Row label={t('certWarn')} hint={t('certWarnHint', { min: MONITORING_BOUNDS.certWarnDays[0], max: MONITORING_BOUNDS.certWarnDays[1] })}>
                {number('certWarnDays', t('certWarn'), t('days'))}
              </Row>
              <Row label={t('certCrit')} hint={t('certCritHint', { min: MONITORING_BOUNDS.certCritDays[0], max: MONITORING_BOUNDS.certCritDays[1] })}>
                {number('certCritDays', t('certCrit'), t('days'))}
              </Row>
            </>
          )}
        </Stack>
      </CardContent>
    </Card>
  )
}

const AUDIT_API = '/api/v1/k8s/settings/audit'

/** The active NodeRestriction test of the audit: off by default. */
function AuditProbeCard(props: SectionProps) {
  const t = useTranslations('settings.kubernetes.audit')
  const [stored, setStored] = useState<boolean | null>(null)
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [hidden, setHidden] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    fetch(AUDIT_API, { cache: 'no-store' })
      .then(async res => {
        if (res.status === 404 || res.status === 403) { setHidden(true); return }
        const body = await res.json().catch(() => null)
        if (res.ok && typeof body?.nodeRestrictionProbe === 'boolean') { setStored(body.nodeRestrictionProbe); setEnabled(body.nodeRestrictionProbe) } else setError(true)
      })
      .catch(() => setError(true))
  }, [])

  const save = useCallback(async () => {
    setError(false)
    const res = await putJson(AUDIT_API, { nodeRestrictionProbe: enabled })
    if (res?.ok) setStored(enabled)
    else setError(true)
    return !!res?.ok
  }, [enabled])
  const reset = useCallback(() => setEnabled(stored), [stored])
  useSection(props, !hidden && enabled !== stored, true, save, reset)

  if (hidden) return null

  return (
    <Card variant='outlined'>
      <CardContent>
        <Stack spacing={1.5}>
          <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('title')}</Typography>
          {error && <Alert severity='error'>{t('error')}</Alert>}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minHeight: 40 }}>
            <Typography variant='body2' sx={{ width: LABEL_WIDTH, flexShrink: 0 }}>{t('label')}</Typography>
            <Box sx={{ width: CONTROL_WIDTH, flexShrink: 0 }}>
              {enabled === null
                ? !error && <K8sSpinner size={18} />
                : <Switch checked={enabled} onChange={e => setEnabled(e.target.checked)} slotProps={{ input: { role: 'switch', 'aria-label': t('label') } }} />}
            </Box>
            <Typography variant='caption' sx={{ color: 'text.secondary', minWidth: 0 }}>{t('hint')}</Typography>
          </Box>
        </Stack>
      </CardContent>
    </Card>
  )
}

/**
 * How a cluster deployment uses Proxmox. Parallelism is how many VMs OpenTofu
 * creates or destroys at once (each one a disk import on the same storage);
 * the timeouts end a deployment or a destruction that never finishes.
 * Deployments started after a save use the new values.
 */
function DeploymentCard(props: SectionProps) {
  const t = useTranslations('settings.kubernetes')
  const [data, setData] = useState<ProvisionSettings | null>(null)
  const [form, setForm] = useState<Form | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)

  const apply = (body: ProvisionSettings) => { setData(body); setForm(toForm(body.settings)) }

  const load = useCallback(async () => {
    const res = await fetch(API, { cache: 'no-store' }).catch(() => null)
    const body = (await res?.json().catch(() => null)) as ProvisionSettings | { error?: string } | null
    if (res?.ok && body && 'settings' in body) { apply(body); return }
    setErrorCode((body as { error?: string } | null)?.error === 'unavailable' ? 'unavailable' : 'load')
  }, [])

  useEffect(() => { void load() }, [load])

  const set = (patch: Partial<Form>) => setForm(f => (f ? { ...f, ...patch } : f))

  const inRange = (field: keyof ProvisionTuning) => {
    if (!data || !form) return false
    const n = Number(form[field])
    return Number.isInteger(n) && n >= data.min[field] && n <= data.max[field]
  }
  const valid = inRange('parallelism') && inRange('applyTimeoutMinutes') && inRange('destroyTimeoutMinutes')
  const dirty = !!data && !!form && JSON.stringify(form) !== JSON.stringify(toForm(data.settings))

  const save = useCallback(async () => {
    if (!form) return false
    setErrorCode(null)
    const res = await putJson(API, {
      parallelism: Number(form.parallelism),
      applyTimeoutMinutes: Number(form.applyTimeoutMinutes),
      destroyTimeoutMinutes: Number(form.destroyTimeoutMinutes),
    })
    const body = await res?.json().catch(() => null)
    if (res?.ok && body?.settings) { apply(body); return true }
    setErrorCode((KNOWN_ERRORS as readonly string[]).includes(body?.error) ? body.error : 'generic')
    return false
  }, [form])
  const reset = useCallback(() => { if (data) setForm(toForm(data.settings)) }, [data])
  useSection(props, dirty, valid, save, reset)

  const minutesField = (field: 'applyTimeoutMinutes' | 'destroyTimeoutMinutes') => (
    <TextField
      size='small' type='number' fullWidth value={form?.[field] ?? ''} error={!!form && !inRange(field)}
      onChange={e => set({ [field]: e.target.value })}
      slotProps={{
        htmlInput: { min: data?.min[field], max: data?.max[field], step: 1, 'aria-label': t(field) },
        input: { endAdornment: <InputAdornment position='end'>{t('minutes')}</InputAdornment> },
      }}
    />
  )

  return (
    <Card variant='outlined'>
      <CardContent>
        <Stack spacing={1.5}>
          <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('deployment')}</Typography>
          {errorCode && <Alert severity='error'>{t(`errors.${errorCode}`)}</Alert>}
          {!data || !form ? (
            !errorCode && <K8sLoading minHeight={100} />
          ) : (
            <>
              <Row label={t('parallelism')} hint={t('parallelismHint', { default: data.defaults.parallelism })}>
                <Select
                  size='small' fullWidth value={form.parallelism} onChange={e => set({ parallelism: String(e.target.value) })}
                  sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('parallelism') }}
                >
                  {Array.from({ length: data.max.parallelism - data.min.parallelism + 1 }, (_, i) => data.min.parallelism + i).map(n => (
                    <MenuItem key={n} value={String(n)}>{n}</MenuItem>
                  ))}
                </Select>
              </Row>
              <Row
                label={t('applyTimeoutMinutes')}
                hint={t('timeoutHint', { min: data.min.applyTimeoutMinutes, max: data.max.applyTimeoutMinutes, default: data.defaults.applyTimeoutMinutes })}
              >
                {minutesField('applyTimeoutMinutes')}
              </Row>
              <Row
                label={t('destroyTimeoutMinutes')}
                hint={t('timeoutHint', { min: data.min.destroyTimeoutMinutes, max: data.max.destroyTimeoutMinutes, default: data.defaults.destroyTimeoutMinutes })}
              >
                {minutesField('destroyTimeoutMinutes')}
              </Row>
              <Typography variant='body2' sx={{ color: 'text.secondary', pt: 1 }}>{t('appliesNext')}</Typography>
            </>
          )}
        </Stack>
      </CardContent>
    </Card>
  )
}

const SECTIONS = ['deployment', 'events', 'monitoring', 'audit', 'podAccess'] as const
type SectionKey = (typeof SECTIONS)[number]

/**
 * Kubernetes settings. Each section reads its own values; one Save, at the
 * bottom right as in the other settings pages, writes every section changed
 * since the last save, and Discard changes puts their saved values back.
 */
export default function KubernetesSettingsTab() {
  const t = useTranslations('settings.kubernetes')
  const toast = useToast()
  const [states, setStates] = useState<Partial<Record<SectionKey, SectionState>>>({})
  const [saving, setSaving] = useState(false)
  const handles = useRef<Partial<Record<SectionKey, SectionHandle | null>>>({})

  // One stable callback and ref per section, so a section re-reports only when its state changes.
  const wiring = useMemo(() => Object.fromEntries(SECTIONS.map(key => [key, {
    onState: (s: SectionState) => setStates(prev => (prev[key]?.dirty === s.dirty && prev[key]?.valid === s.valid ? prev : { ...prev, [key]: s })),
    ref: (h: SectionHandle | null) => { handles.current[key] = h },
  }])) as Record<SectionKey, SectionProps>, [])

  const changed = SECTIONS.filter(key => states[key]?.dirty)
  const dirty = changed.length > 0
  const valid = changed.every(key => states[key]?.valid)

  const save = async () => {
    setSaving(true)
    const results = await Promise.all(changed.map(key => handles.current[key]?.save() ?? Promise.resolve(false)))
    setSaving(false)
    if (results.every(Boolean)) toast.success(t('saved'))
    else toast.error(t('saveFailed'))
  }

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant='h5' sx={{ fontWeight: 600 }}>{t('title')}</Typography>
        <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('description')}</Typography>
      </Box>

      <DeploymentCard {...wiring.deployment} />
      <EventHistoryCard {...wiring.events} />
      <MonitoringCard {...wiring.monitoring} />
      <AuditProbeCard {...wiring.audit} />
      <PodAccessCard {...wiring.podAccess} />

      <Box sx={{ display: 'flex', gap: 1, justifyContent: 'flex-end' }}>
        <Button disabled={!dirty || saving} onClick={() => changed.forEach(key => handles.current[key]?.reset())}>
          {t('discard')}
        </Button>
        <Button
          variant='contained' onClick={() => { void save() }} disabled={!dirty || !valid || saving}
          startIcon={saving ? <K8sSpinner size={16} /> : <i className='ri-save-line' />}
        >
          {t('save')}
        </Button>
      </Box>
    </Stack>
  )
}
