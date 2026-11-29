'use client'

import { useState } from 'react'
import {
  Alert, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel,
  MenuItem, Select, Stack, Switch, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import { KIND_ICON, KIND_ORDER, EMPTY_FORM, bodyOf, errorKey, fieldsOf, formOf, formReady, type RegistryForm } from './registryUi'

/** Label column: every control starts at the same place. */
const LABEL_WIDTH = 170

function Row({ label, children, top }: { label: string; children: React.ReactNode; top?: boolean }) {
  return (
    <Box sx={{ display: 'flex', alignItems: top ? 'flex-start' : 'center', gap: 2, minHeight: 40 }}>
      <Typography variant='body2' sx={{ width: LABEL_WIDTH, flexShrink: 0, pt: top ? 1 : 0 }}>{label}</Typography>
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

type Props = {
  open: boolean
  /** The registry being changed, or null to add one. */
  editing: RegistryPublic | null
  onClose: () => void
  onSaved: (registry: RegistryPublic) => void
}

/** Add or change a container registry: one setting per line, the fields the kind needs. */
export default function RegistryDialog({ open, editing, onClose, onSaved }: Props) {
  const t = useTranslations('kubernetes.registries')
  // Mounted each time it opens (keyed by the registry): it starts from the props.
  const [form, setForm] = useState<RegistryForm>(() => (editing ? formOf(editing) : EMPTY_FORM))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const set = (patch: Partial<RegistryForm>) => setForm(f => ({ ...f, ...patch }))
  const f = fieldsOf(form.kind)

  const save = async () => {
    setSaving(true)
    setError(null)
    const res = await fetch(editing ? `/api/v1/k8s/registries/${editing.id}` : '/api/v1/k8s/registries', {
      method: editing ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyOf(form, editing)),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setSaving(false)
    if (res?.ok && body?.registry) {
      onSaved(body.registry)
      return
    }
    setError(errorKey(body?.error))
  }

  const text = (field: keyof RegistryForm, label: string, extra: Record<string, unknown> = {}) => (
    <Row label={label}>
      <TextField
        size='small' fullWidth value={form[field] as string} onChange={e => set({ [field]: e.target.value })}
        slotProps={{ htmlInput: { 'aria-label': label } }} {...extra}
      />
    </Row>
  )

  return (
    <Dialog open={open} onClose={() => { if (!saving) onClose() }} maxWidth='sm' fullWidth>
      <DialogTitle>{editing ? t('dialog.editTitle') : t('dialog.addTitle')}</DialogTitle>
      <DialogContent>
        <Stack spacing={1} sx={{ pt: 1 }}>
          {text('name', t('dialog.name'))}
          <Row label={t('dialog.kind')}>
            <Select
              size='small' fullWidth value={form.kind} onChange={e => set({ kind: e.target.value as RegistryForm['kind'] })}
              sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('dialog.kind') }}
            >
              {KIND_ORDER.map(k => (
                <MenuItem key={k} value={k}>
                  <Stack direction='row' spacing={1} alignItems='center'>
                    <i className={KIND_ICON[k]} style={{ fontSize: 16 }} />
                    <span>{t(`kinds.${k}`)}</span>
                  </Stack>
                </MenuItem>
              ))}
            </Select>
          </Row>
          {f.apiUrl && text('apiUrl', t(`dialog.apiUrl.${form.kind}`), { placeholder: 'https://' })}
          {f.registryHost && text('registryHost', t('dialog.registryHost'), { placeholder: 'registry.gitlab.com' })}
          {f.namespace && text('namespace', t(`dialog.namespace.${form.kind}`))}
          {text('username', t('dialog.username'))}
          <Row label={t(`dialog.secret.${form.kind}`)}>
            <TextField
              size='small' fullWidth type='password' autoComplete='new-password' value={form.secret}
              onChange={e => set({ secret: e.target.value, clearSecret: false })}
              placeholder={editing?.hasSecret ? t('dialog.secretKept') : ''}
              slotProps={{ htmlInput: { 'aria-label': t(`dialog.secret.${form.kind}`) } }}
            />
          </Row>
          {editing?.hasSecret && !form.secret && (
            <Row label=''>
              <FormControlLabel
                sx={{ m: 0 }}
                control={<Checkbox size='small' checked={form.clearSecret} onChange={e => set({ clearSecret: e.target.checked })} />}
                label={<Typography variant='body2'>{t('dialog.clearSecret')}</Typography>}
              />
            </Row>
          )}
          {f.tls && (
            <>
              <Row label={t('dialog.ca')} top>
                <TextField
                  size='small' fullWidth multiline minRows={2} maxRows={6} value={form.caDataPem}
                  onChange={e => set({ caDataPem: e.target.value })}
                  placeholder={editing?.hasCa ? t('dialog.caKept') : '-----BEGIN CERTIFICATE-----'}
                  slotProps={{ htmlInput: { 'aria-label': t('dialog.ca'), style: { fontSize: 13 } } }}
                />
              </Row>
              <Row label={t('dialog.insecure')}>
                <Switch
                  size='small' checked={form.insecureSkipTlsVerify} onChange={e => set({ insecureSkipTlsVerify: e.target.checked })}
                  slotProps={{ input: { 'aria-label': t('dialog.insecure') } }}
                />
              </Row>
            </>
          )}
          <Typography variant='caption' color='text.secondary' sx={{ pt: 0.5 }}>{t(`dialog.hint.${form.kind}`)}</Typography>
          {error && <Alert severity='error'>{t(`errors.${error}`)}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>{t('dialog.cancel')}</Button>
        <Button
          variant='contained' onClick={() => { void save() }} disabled={saving || !formReady(form, editing)}
          startIcon={saving ? <CircularProgress size={16} color='inherit' /> : undefined}
        >
          {t('dialog.save')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
