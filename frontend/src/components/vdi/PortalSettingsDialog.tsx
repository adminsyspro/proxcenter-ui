'use client'

import { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material'

import { RealmChecks, SourcesField, sourcesProblem, splitSources, storedSourcesNote, type RealmChoice } from './PortalFields'
import { vdiErrorText, type VdiPortalRow } from './types'

/** What changed, nothing else: a portal stored without sources can still have its message edited. */
export interface PortalSettingsBody {
  /** Empty clears the setting. */
  loginMessage?: string
  supportText?: string
  supportUrl?: string
  allowedCidrs?: string[]
  realmIds?: string[]
}

interface Props {
  portal: VdiPortalRow | null
  /** Realms of every tenant. */
  realms: RealmChoice[]
  onClose: () => void
  /** Resolves to null once saved, or to an error code of the API. */
  onSubmit: (portal: VdiPortalRow, body: PortalSettingsBody) => Promise<string | null>
}

const MESSAGE_MAX = 1000
const TEXT_MAX = 200

/**
 * The settings of a portal: the sources it may call from, the realms it serves,
 * and what its sign-in page shows (an admin message and a support contact).
 */
export default function PortalSettingsDialog({ portal, realms, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  // The portal as it was when the dialog opened: what the admin changed is told against it.
  const [opened, setOpened] = useState<VdiPortalRow | null>(null)
  const [cidrs, setCidrs] = useState('')
  const [realmIds, setRealmIds] = useState<string[]>([])
  /** The realms a save would detach, while it waits for the confirmation. */
  const [detach, setDetach] = useState<RealmChoice[] | null>(null)
  const [message, setMessage] = useState('')
  const [text, setText] = useState('')
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setDetach(null)
    if (!portal) return
    setOpened(portal)
    setCidrs(portal.allowedCidrs.join('\n'))
    setRealmIds(portal.realms.map(r => r.id))
    setMessage(portal.loginMessage ?? '')
    setText(portal.supportText ?? '')
    setUrl(portal.supportUrl ?? '')
    setError(null)
    setSaving(false)
    // Only when the dialog opens for a portal: the list refresh hands over a new row object every few seconds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [portal?.id])

  const urlBad = url.trim() !== '' && !/^https:\/\/\S+$/.test(url.trim())

  const stored = opened?.allowedCidrs ?? []
  const attached = opened?.realms ?? []
  const sources = splitSources(cidrs)
  const sourcesChanged = sources.join() !== stored.join()
  const problem = sourcesChanged ? sourcesProblem(t as any, sources) : null
  const emptied = sourcesChanged && sources.length === 0
  const realmsChanged = realmIds.length !== attached.length || attached.some(r => !realmIds.includes(r.id))
  // An attached realm stays on screen even when the list of realms could not be read.
  const choices = [...realms, ...attached.filter(r => !realms.some(x => x.id === r.id)).map(r => ({ id: r.id, label: r.name }))]
  const invalid = urlBad || !!problem || emptied

  const submit = async (confirmed: boolean) => {
    if (!portal || !opened || invalid) return
    const body: PortalSettingsBody = {}
    if (message.trim() !== (opened.loginMessage ?? '')) body.loginMessage = message.trim()
    if (text.trim() !== (opened.supportText ?? '')) body.supportText = text.trim()
    if (url.trim() !== (opened.supportUrl ?? '')) body.supportUrl = url.trim()
    if (sourcesChanged) body.allowedCidrs = sources
    if (realmsChanged) body.realmIds = realmIds
    if (Object.keys(body).length === 0) return onClose()
    // Against the portal as it is now: the list sent replaces its realms, one attached meanwhile included.
    const detached = realmsChanged ? portal.realms.filter(r => !realmIds.includes(r.id)) : []
    if (detached.length > 0 && !confirmed) return setDetach(detached.map(r => ({ id: r.id, label: choices.find(c => c.id === r.id)?.label ?? r.name })))
    setDetach(null)
    setSaving(true)
    const code = await onSubmit(portal, body)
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
          <SourcesField value={cidrs} onChange={setCidrs} problem={problem} error={emptied} note={sourcesChanged ? null : storedSourcesNote(t as any, stored)} />
          <RealmChecks choices={choices} value={realmIds} onChange={setRealmIds} />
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
        <Button variant='contained' disabled={saving || invalid} onClick={() => submit(false)}>{t('portals.settingsSave')}</Button>
      </DialogActions>

      <Dialog open={!!detach} onClose={() => setDetach(null)} maxWidth='xs' fullWidth>
        <DialogTitle sx={{ overflowWrap: 'anywhere' }}>{t('portals.detachTitle', { names: detach?.map(r => r.label).join(', ') ?? '' })}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Typography variant='body2'>{t('portals.detachConfirm', { count: detach?.length ?? 1 })}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDetach(null)}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' onClick={() => submit(true)}>{t('portals.detach')}</Button>
        </DialogActions>
      </Dialog>
    </Dialog>
  )
}
