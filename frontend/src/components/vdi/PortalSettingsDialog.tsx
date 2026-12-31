'use client'

import { useEffect, useRef, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material'

import { RdpSourcesField, RealmChecks, SourcesField, sourcesProblem, splitSources, storedSourcesNote, type CheckChoice } from './PortalFields'
import { vdiErrorText, type VdiPortalRow } from './types'

/** What changed, nothing else: a portal stored without sources can still have its message edited. */
export interface PortalSettingsBody {
  /** Empty clears the setting. */
  loginMessage?: string
  supportText?: string
  supportUrl?: string
  allowedCidrs?: string[]
  rdpSources?: string[]
  realmIds?: string[]
}

interface Props {
  portal: VdiPortalRow | null
  /** The other enabled portals whose desktops let in any address, by name. */
  withoutRdpSources?: string[]
  /** Another enabled portal has such addresses. */
  rdpSourcesOpens?: boolean
  /** Realms of every tenant. */
  realms: CheckChoice[]
  /** Why there are no realms to choose from, null once they are read. */
  realmsMissing: 'loading' | 'error' | null
  /** Label of a realm by its id, those attached to a portal included. */
  realmLabels: Map<string, string>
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
export default function PortalSettingsDialog({ portal, withoutRdpSources = [], rdpSourcesOpens = false, realms, realmsMissing, realmLabels, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  // The portal as it was when the dialog opened: what the admin changed is told against it.
  const [opened, setOpened] = useState<VdiPortalRow | null>(null)
  const [cidrs, setCidrs] = useState('')
  const [rdpCidrs, setRdpCidrs] = useState('')
  const [realmIds, setRealmIds] = useState<string[]>([])
  const [confirming, setConfirming] = useState(false)
  /** Names in the confirmation. They outlive it: it still shows them while it closes. */
  const [detachNames, setDetachNames] = useState<string[]>([])
  const [message, setMessage] = useState('')
  const [text, setText] = useState('')
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  /** Set at the first click, before the button shows as disabled. */
  const busy = useRef(false)
  /** Counts the openings: an answer that comes after another one is not for the dialog on screen. */
  const opening = useRef(0)

  useEffect(() => {
    opening.current += 1
    busy.current = false
    setConfirming(false)
    if (!portal) return
    setOpened(portal)
    setCidrs(portal.allowedCidrs.join('\n'))
    setRdpCidrs((portal.rdpSources ?? []).join('\n'))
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
  const problem = sourcesChanged ? sourcesProblem(t, sources) : null
  const rdpSources = splitSources(rdpCidrs)
  const rdpSourcesChanged = rdpSources.join() !== (opened?.rdpSources ?? []).join()
  const rdpProblem = rdpSourcesChanged ? sourcesProblem(t, rdpSources) : null
  const emptied = sourcesChanged && sources.length === 0
  // What this admin did, against what the dialog showed when it opened.
  const ticked = realmIds.filter(id => !attached.some(r => r.id === id))
  const unticked = attached.filter(r => !realmIds.includes(r.id)).map(r => r.id)
  // An attached realm stays on screen even when the list of realms could not be read.
  const choices = [...realms, ...attached.filter(r => !realms.some(x => x.id === r.id)).map(r => ({ id: r.id, label: realmLabels.get(r.id) ?? r.name }))]
  const invalid = urlBad || !!problem || !!rdpProblem || emptied

  const submit = async (confirmed: boolean) => {
    if (!portal || !opened || invalid || busy.current || (confirmed && !confirming)) return
    const body: PortalSettingsBody = {}
    if (message.trim() !== (opened.loginMessage ?? '')) body.loginMessage = message.trim()
    if (text.trim() !== (opened.supportText ?? '')) body.supportText = text.trim()
    if (url.trim() !== (opened.supportUrl ?? '')) body.supportUrl = url.trim()
    if (sourcesChanged) body.allowedCidrs = sources
    if (rdpSourcesChanged) body.rdpSources = rdpSources
    // The API replaces the whole list: apply this admin's changes to the portal
    // as last read, so that those of another admin stay. One made since that
    // read (15 s at most, the refresh of the list) is still overwritten.
    const kept = portal.realms.filter(r => !unticked.includes(r.id))
    const added = ticked.filter(id => !portal.realms.some(r => r.id === id))
    const detached = portal.realms.filter(r => unticked.includes(r.id))
    if (added.length > 0 || detached.length > 0) body.realmIds = [...kept.map(r => r.id), ...added]
    if (Object.keys(body).length === 0) return onClose()
    if (detached.length > 0 && !confirmed) {
      setDetachNames(detached.map(r => realmLabels.get(r.id) ?? r.name))
      setConfirming(true)
      return
    }
    setConfirming(false)
    busy.current = true
    setSaving(true)
    const mine = opening.current
    const code = await onSubmit(portal, body)
    if (opening.current !== mine) return
    busy.current = false
    setSaving(false)
    if (code === null) onClose()
    else setError(code)
  }

  return (
    <Dialog open={!!portal} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{portal ? `${t('portals.settingsTitle')}: ${portal.name}` : ''}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={2.5}>
          {error && <Alert severity='error'>{vdiErrorText(t, error)}</Alert>}
          <SourcesField value={cidrs} onChange={setCidrs} problem={problem} error={emptied} note={sourcesChanged ? null : storedSourcesNote(t, stored)} />
          <RdpSourcesField value={rdpCidrs} onChange={setRdpCidrs} problem={rdpProblem} without={withoutRdpSources} opens={rdpSourcesOpens && !!opened?.enabled} />
          <RealmChecks choices={choices} missing={realmsMissing} value={realmIds} onChange={setRealmIds} />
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

      <Dialog open={confirming} onClose={() => setConfirming(false)} maxWidth='xs' fullWidth>
        <DialogTitle sx={{ overflowWrap: 'anywhere' }}>{t('portals.detachTitle', { names: detachNames.join(', ') })}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Typography variant='body2'>{t('portals.detachConfirm', { count: detachNames.length })}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirming(false)}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' disabled={saving || !confirming} onClick={() => submit(true)}>{t('portals.detach')}</Button>
        </DialogActions>
      </Dialog>
    </Dialog>
  )
}
