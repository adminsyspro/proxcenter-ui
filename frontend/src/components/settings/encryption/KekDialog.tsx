'use client'

// Sets the key-encrypting key from the settings card (roadmap#311): a KMS and
// its credential, or back to the installation's configuration. The server
// proves the new key with a round trip before saving; the credential is never
// sent back, a field left empty keeps the stored one. One setting per line.

import { useState } from 'react'

import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Stack, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { useLicense } from '@/contexts/LicenseContext'
import { Features } from '@/lib/license/features'

import KekProviderIcon from './KekProviderIcon'

type Kind = 'config' | 'vault' | 'ovh' | 'scaleway'

interface FieldSpec { name: string; key: string; required?: boolean; secret?: boolean; multiline?: boolean; placeholder?: string; hint?: boolean }

// Mirrors KMS_FIELDS (lib/crypto/keyring/kekSettings.ts).
const FIELDS: Record<Exclude<Kind, 'config'>, FieldSpec[]> = {
  vault: [
    { name: 'PROXCENTER_KEK_VAULT_ADDR', key: 'vaultAddr', required: true, placeholder: 'https://vault.example.com:8200' },
    { name: 'PROXCENTER_KEK_VAULT_KEY', key: 'vaultKey', required: true, placeholder: 'proxcenter' },
    { name: 'PROXCENTER_KEK_VAULT_MOUNT', key: 'vaultMount', placeholder: 'transit' },
    { name: 'PROXCENTER_KEK_VAULT_NAMESPACE', key: 'vaultNamespace' },
    { name: 'PROXCENTER_KEK_VAULT_ROLE_ID', key: 'vaultRoleId', required: true },
    { name: 'PROXCENTER_KEK_VAULT_SECRET_ID', key: 'vaultSecretId', required: true, secret: true },
    { name: 'PROXCENTER_KEK_VAULT_CA_PEM', key: 'vaultCa', multiline: true, placeholder: '-----BEGIN CERTIFICATE-----', hint: true },
  ],
  ovh: [
    { name: 'PROXCENTER_KEK_OVH_ENDPOINT', key: 'ovhEndpoint', required: true, placeholder: 'https://eu-west-rbx.okms.ovh.net' },
    { name: 'PROXCENTER_KEK_OVH_OKMS_ID', key: 'ovhOkmsId', required: true },
    { name: 'PROXCENTER_KEK_OVH_KEY_ID', key: 'ovhKeyId', required: true },
    { name: 'PROXCENTER_KEK_OVH_TOKEN', key: 'ovhToken', required: true, secret: true },
  ],
  scaleway: [
    { name: 'PROXCENTER_KEK_SCALEWAY_REGION', key: 'scalewayRegion', required: true, placeholder: 'fr-par' },
    { name: 'PROXCENTER_KEK_SCALEWAY_KEY_ID', key: 'scalewayKeyId', required: true },
    { name: 'PROXCENTER_KEK_SCALEWAY_SECRET_KEY', key: 'scalewaySecretKey', required: true, secret: true },
  ],
}

const ALL_FIELDS = Object.values(FIELDS).flat()

export interface KekForm { kind: Exclude<Kind, 'config'>; fields: Record<string, string>; secretsSet: string[] }

interface Props {
  open: boolean
  form: KekForm | null
  recoveryKey: boolean
  onClose: () => void
  onCreateRecovery: () => void
  onSaved: (changed: boolean) => void
}

/** Mounted at each opening (key), so it starts from what is stored. */
export default function KekDialog({ open, form, recoveryKey, onClose, onCreateRecovery, onSaved }: Readonly<Props>) {
  const t = useTranslations('settings.encryption.kek')
  const [kind, setKind] = useState<Kind>(form?.kind ?? 'config')
  const [values, setValues] = useState<Record<string, string>>(form?.fields ?? {})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ code: string; detail?: string } | null>(null)
  const { hasFeature } = useLicense()
  // Setting a KMS is Enterprise; the one already stored stays shown.
  const kmsLicensed = hasFeature(Features.KEY_MANAGEMENT)
  const kmsLocked = (k: Exclude<Kind, 'config'>) => !kmsLicensed && form?.kind !== k

  const fields = kind === 'config' ? [] : FIELDS[kind]
  // A credential already stored for this KMS may stay empty: it is kept.
  const kept = (f: FieldSpec) => Boolean(f.secret && form?.kind === kind && form.secretsSet.includes(f.name))
  const complete = fields.every(f => !f.required || values[f.name]?.trim() || kept(f))
  const needsRecovery = kind !== 'config' && !recoveryKey

  async function save() {
    setBusy(true)
    setError(null)
    try {
      const settings = Object.fromEntries(fields.map(f => [f.name, values[f.name] ?? '']))
      const res = await fetch('/api/v1/settings/encryption/kek', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(kind === 'config' ? { kind } : { kind, settings }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError({ code: typeof body?.error === 'string' && t.has(`errors.${body.error}`) ? body.error : 'generic', detail: body?.detail })
        return
      }
      onSaved(Boolean(body?.data?.changed))
    } finally {
      setBusy(false)
    }
  }

  // "PROXCENTER_KEK_OVH_KEY_ID is required" reads with the label of the field.
  function detail(text?: string): string | undefined {
    const field = text ? ALL_FIELDS.find(f => text.startsWith(`${f.name} `)) : undefined
    if (!field) return text
    const label = t(`fields.${field.key}` as 'fields.ovhKeyId')
    return text?.endsWith('is required') ? t('fieldRequired', { label }) : t('fieldInvalid', { label })
  }

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t('title')}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <TextField select size='small' label={t('provider')} value={kind} onChange={e => { setKind(e.target.value as Kind); setError(null) }}>
            <MenuItem value='config'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <KekProviderIcon kind='config' />
                <span>{t('kinds.config')}</span>
              </Box>
            </MenuItem>
            {(['vault', 'ovh', 'scaleway'] as const).map(k => (
              <MenuItem key={k} value={k} disabled={kmsLocked(k)}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                  <KekProviderIcon kind={k} />
                  <span>{t(`kinds.${k}`)}</span>
                  {kmsLocked(k) && (
                    <Box component='span' sx={{ ml: 'auto', display: 'flex', alignItems: 'center', gap: 0.5, fontSize: 12 }}>
                      <i className='ri-lock-line' style={{ fontSize: 14 }} />
                      <span>Enterprise</span>
                    </Box>
                  )}
                </Box>
              </MenuItem>
            ))}
          </TextField>
          {!kmsLicensed && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('kmsEnterprise')}</Typography>}
          {kind === 'config' && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('configBody')}</Typography>}
          {kind !== 'config' && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t(`help.${kind}`)}</Typography>}
          {fields.map(f => (
            <TextField
              key={f.name} size='small' fullWidth label={t(`fields.${f.key}` as 'fields.ovhKeyId')} required={f.required && !kept(f)}
              type={f.secret ? 'password' : 'text'} autoComplete={f.secret ? 'new-password' : 'off'}
              multiline={f.multiline} minRows={f.multiline ? 3 : undefined}
              placeholder={kept(f) ? t('keptSecret') : f.placeholder}
              helperText={f.hint ? t(`hints.${f.key}` as 'hints.vaultCa') : undefined}
              value={values[f.name] ?? ''} onChange={e => setValues(v => ({ ...v, [f.name]: e.target.value }))}
              // A kept credential shows its placeholder at once: the field is not empty for nothing.
              slotProps={{ htmlInput: { spellCheck: false, ...(f.multiline ? { style: { fontFamily: 'monospace', fontSize: 12 } } : {}) }, ...(kept(f) ? { inputLabel: { shrink: true } } : {}) }}
            />
          ))}
          {needsRecovery && (
            <Alert severity='warning'>
              {t('recoveryFirst')}
              <Box sx={{ mt: 1 }}>
                <Button variant='outlined' color='warning' size='small' onClick={onCreateRecovery}>{t('createRecovery')}</Button>
              </Box>
            </Alert>
          )}
          {error && <Alert severity='error'>{t(`errors.${error.code}` as 'errors.generic', { detail: detail(error.detail) ?? '' })}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant='contained' disabled={busy || !complete || needsRecovery} onClick={() => void save()}
          startIcon={busy ? <CircularProgress size={14} color='inherit' /> : undefined}>
          {busy ? t('testing') : t('save')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
