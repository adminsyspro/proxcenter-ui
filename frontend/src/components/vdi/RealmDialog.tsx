'use client'

import { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, MenuItem, Stack, Switch, TextField } from '@mui/material'

import { SMALL_SELECT_SX, vdiErrorText, type VdiRealmRow } from './types'

export interface RealmCreateBody {
  name: string
  kind: 'ldap' | 'oidc'
  enabled: boolean
}

export interface RealmPatchBody {
  name: string
  enabled: boolean
}

interface Props {
  open: boolean
  /** Null to create a realm. */
  realm: VdiRealmRow | null
  onClose: () => void
  /** Resolves to an error code of the API, or null once saved. */
  onSubmit: (body: RealmCreateBody | RealmPatchBody) => Promise<string | null>
}

/**
 * Create or edit a realm (roadmap#285): its name, its type (fixed once the
 * realm exists, as the API keeps it) and whether its users may sign in.
 */
export default function RealmDialog({ open, realm, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  const [name, setName] = useState('')
  const [kind, setKind] = useState<'ldap' | 'oidc'>('ldap')
  const [enabled, setEnabled] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setName(realm?.name ?? '')
    setKind(realm?.kind ?? 'ldap')
    setEnabled(realm?.enabled ?? true)
    setError(null)
    setSaving(false)
  }, [open, realm])

  const valid = name.trim() !== ''

  const submit = async () => {
    if (!valid) return
    setSaving(true)
    const code = await onSubmit(realm ? { name: name.trim(), enabled } : { name: name.trim(), kind, enabled })
    setSaving(false)
    if (code) setError(code)
    else onClose()
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth='xs' fullWidth>
      <DialogTitle>{realm ? t('realms.editTitle', { name: realm.name }) : t('realms.createTitle')}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={2.5}>
          {error && <Alert severity='error'>{error === 'name_taken' ? t('realms.nameTaken') : vdiErrorText(t as any, error)}</Alert>}
          <TextField size='small' label={t('realms.name')} value={name} onChange={e => setName(e.target.value)} slotProps={{ htmlInput: { maxLength: 64 } }} fullWidth />
          <TextField
            select size='small' fullWidth sx={SMALL_SELECT_SX} label={t('realms.kind')} value={kind} disabled={!!realm}
            helperText={realm ? t('realms.kindFixed') : undefined}
            onChange={e => setKind(e.target.value as 'ldap' | 'oidc')}
          >
            <MenuItem value='ldap'>{t('realms.kinds.ldap')}</MenuItem>
            <MenuItem value='oidc'>{t('realms.kinds.oidc')}</MenuItem>
          </TextField>
          <FormControlLabel control={<Switch size='small' checked={enabled} onChange={e => setEnabled(e.target.checked)} />} label={t('realms.enabled')} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' disabled={!valid || saving} onClick={submit}>{t('common.save')}</Button>
      </DialogActions>
    </Dialog>
  )
}
