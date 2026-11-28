'use client'
import { useCallback, useEffect, useState } from 'react'
import {
  Alert, Box, Button, Card, CardContent, CircularProgress, InputAdornment, MenuItem, Select, Stack, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { ProvisionSettings, ProvisionTuning } from '@/lib/k8s/provisionOrchestrator'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'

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
      <Typography variant='caption' color='text.secondary' sx={{ minWidth: 0 }}>{hint}</Typography>
    </Box>
  )
}

/**
 * Kubernetes settings: how a cluster deployment uses Proxmox. Parallelism is
 * how many VMs OpenTofu creates or destroys at once (each one a disk import
 * on the same storage); the timeouts end a deployment or a destruction that
 * never finishes. Deployments started after a save use the new values.
 */
export default function KubernetesSettingsTab() {
  const t = useTranslations('settings.kubernetes')
  const [data, setData] = useState<ProvisionSettings | null>(null)
  const [form, setForm] = useState<Form | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [errorCode, setErrorCode] = useState<string | null>(null)

  const apply = (body: ProvisionSettings) => { setData(body); setForm(toForm(body.settings)) }

  const load = useCallback(async () => {
    const res = await fetch(API, { cache: 'no-store' }).catch(() => null)
    const body = (await res?.json().catch(() => null)) as ProvisionSettings | { error?: string } | null
    if (res?.ok && body && 'settings' in body) { apply(body); return }
    setErrorCode((body as { error?: string } | null)?.error === 'unavailable' ? 'unavailable' : 'load')
  }, [])

  useEffect(() => { void load() }, [load])

  const set = (patch: Partial<Form>) => { setForm(f => (f ? { ...f, ...patch } : f)); setSaved(false) }

  const inRange = (field: keyof ProvisionTuning) => {
    if (!data || !form) return false
    const n = Number(form[field])
    return Number.isInteger(n) && n >= data.min[field] && n <= data.max[field]
  }
  const valid = inRange('parallelism') && inRange('applyTimeoutMinutes') && inRange('destroyTimeoutMinutes')

  const save = async () => {
    if (!form) return
    setSaving(true)
    setErrorCode(null)
    const res = await fetch(API, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parallelism: Number(form.parallelism),
        applyTimeoutMinutes: Number(form.applyTimeoutMinutes),
        destroyTimeoutMinutes: Number(form.destroyTimeoutMinutes),
      }),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setSaving(false)
    if (res?.ok && body?.settings) { apply(body); setSaved(true); return }
    setErrorCode((KNOWN_ERRORS as readonly string[]).includes(body?.error) ? body.error : 'generic')
  }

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
    <Stack spacing={3}>
      <Box>
        <Typography variant='h5' fontWeight={600}>{t('title')}</Typography>
        <Typography variant='body2' color='text.secondary'>{t('description')}</Typography>
      </Box>

      <Card variant='outlined'>
        <CardContent>
          <Stack spacing={1.5}>
            <Typography variant='subtitle1' fontWeight={600}>{t('deployment')}</Typography>
            {errorCode && <Alert severity='error'>{t(`errors.${errorCode}`)}</Alert>}
            {saved && <Alert severity='success'>{t('saved')}</Alert>}
            {!data || !form ? (
              !errorCode && <CircularProgress size={20} />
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
                <Typography variant='body2' color='text.secondary' sx={{ pt: 1 }}>{t('appliesNext')}</Typography>
                <Box sx={{ pl: `${LABEL_WIDTH}px`, ml: 2 }}>
                  <Button
                    variant='contained' onClick={() => { void save() }} disabled={!valid || saving}
                    startIcon={saving ? <CircularProgress size={16} color='inherit' /> : undefined}
                  >
                    {saving ? t('saving') : t('save')}
                  </Button>
                </Box>
              </>
            )}
          </Stack>
        </CardContent>
      </Card>
    </Stack>
  )
}
