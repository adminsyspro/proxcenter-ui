'use client'

import { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField } from '@mui/material'

import { vdiErrorText, type VdiPortalRow } from './types'

export interface PortalSettingsBody {
  /** Empty clears the setting. */
  loginMessage: string
  supportText: string
  supportUrl: string
}

interface Props {
  portal: VdiPortalRow | null
  onClose: () => void
  /** Resolves to null once saved, or to an error code of the API. */
  onSubmit: (portal: VdiPortalRow, body: PortalSettingsBody) => Promise<string | null>
}

const MESSAGE_MAX = 1000
const TEXT_MAX = 200

/** What the portal shows on its sign-in page: an admin message and a support contact. */
export default function PortalSettingsDialog({ portal, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  const [message, setMessage] = useState('')
  const [text, setText] = useState('')
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!portal) return
    setMessage(portal.loginMessage ?? '')
    setText(portal.supportText ?? '')
    setUrl(portal.supportUrl ?? '')
    setError(null)
    setSaving(false)
    // Only when the dialog opens for a portal: the list refresh hands over a new row object every few seconds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [portal?.id])

  const urlBad = url.trim() !== '' && !/^https:\/\/\S+$/.test(url.trim())

  const submit = async () => {
    if (!portal || urlBad) return
    setSaving(true)
    const code = await onSubmit(portal, { loginMessage: message.trim(), supportText: text.trim(), supportUrl: url.trim() })
    setSaving(false)
    if (code === null) onClose()
    else setError(code)
  }

  return (
    <Dialog open={!!portal} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{portal ? `${t('portals.settingsTitle')}: ${portal.name}` : ''}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={2.5}>
          {error && <Alert severity='error'>{vdiErrorText(t as any, error)}</Alert>}
          <TextField
            size='small' label={t('portals.loginMessage')} helperText={t('portals.loginMessageHelp')} value={message}
            onChange={e => setMessage(e.target.value)} multiline minRows={3} maxRows={8} fullWidth
            slotProps={{ htmlInput: { maxLength: MESSAGE_MAX } }}
          />
          <TextField
            size='small' label={t('portals.supportText')} helperText={t('portals.supportTextHelp')} value={text}
            onChange={e => setText(e.target.value)} fullWidth slotProps={{ htmlInput: { maxLength: TEXT_MAX } }}
          />
          <TextField
            size='small' label={t('portals.supportUrl')} helperText={urlBad ? t('portals.supportUrlInvalid') : t('portals.supportUrlHelp')}
            error={urlBad} value={url} onChange={e => setUrl(e.target.value)} fullWidth
            slotProps={{ htmlInput: { spellCheck: false, inputMode: 'url' } }}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' disabled={saving || urlBad} onClick={submit}>{t('portals.settingsSave')}</Button>
      </DialogActions>
    </Dialog>
  )
}
