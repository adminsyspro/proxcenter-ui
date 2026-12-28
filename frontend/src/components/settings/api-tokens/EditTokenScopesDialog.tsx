'use client'

// Change the rights of an existing token (roadmap#284), from the token grid and
// the service accounts panel. The secret stays: nothing to update where the
// token is used. The server judges every added right again.
import { useEffect, useState } from 'react'

import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import ScopePicker from './ScopePicker'
import { ALL_SCOPE_IDS } from '@/lib/api-tokens/scopes'

export type EditedToken = { id: string; name: string; scopes: string[] }

type Props = {
  token: EditedToken
  onClose: () => void
  onSaved: () => void
}

/** Mounted for one token, by its key: the selection starts from the rights it has now, whatever the list showed. */
export default function EditTokenScopesDialog({ token, onClose, onSaved }: Readonly<Props>) {
  const t = useTranslations('settings.apiTokens')
  const [current, setCurrent] = useState(token.scopes)
  const [scopes, setScopes] = useState(token.scopes)
  // What the token may carry after the edit: undefined while asked, null when the check failed.
  const [allowed, setAllowed] = useState<string[] | null | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    void (async () => {
      let list: string[] | null = null
      try {
        const res = await fetch(`/api/v1/settings/api-tokens/grantable-scopes?tokenId=${encodeURIComponent(token.id)}`)
        const json = res.ok ? await res.json() : null
        if (active && Array.isArray(json?.data?.grantable) && Array.isArray(json.data.current)) {
          list = json.data.grantable
          setCurrent(json.data.current)
          setScopes(json.data.current)
        }
      } catch {
        // Network failure: list stays null, no right can be added.
      }
      if (active) setAllowed(list)
    })()
    return () => {
      active = false
    }
  }, [token.id])

  function blockerOf(scope: string): string {
    if (allowed === undefined) return t('dialog.scopesLoading')
    if (allowed === null) return t('dialog.grantableError')
    return allowed.includes(scope) ? '' : t('dialog.scopeNotAddable')
  }

  // Canonical order, whatever the order rows were picked in.
  const wanted = ALL_SCOPE_IDS.filter(scope => scopes.includes(scope))
  const changed = wanted.length !== current.length || wanted.some(scope => !current.includes(scope))

  async function save() {
    setSaving(true)
    setError('')
    try {
      const res = await fetch(`/api/v1/settings/api-tokens/${token.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scopes: wanted, previous: current }),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => null)
        setError([json?.error || t('editError'), json?.scope].filter(Boolean).join(' : '))
        return
      }
      onSaved()
    } catch {
      setError(t('editError'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onClose={saving ? undefined : onClose} fullWidth maxWidth='sm'>
      <DialogTitle>{t('editTitle', { name: token.name })}</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          {error && <Alert severity='error'>{error}</Alert>}
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('editHint')}</Typography>
          <div>
            <ScopePicker scopes={scopes} blockerOf={blockerOf} checksReads onChange={setScopes} />
          </div>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>{t('dialog.cancel')}</Button>
        <Button variant='contained' onClick={() => void save()} disabled={saving || !allowed || !changed || wanted.length === 0}>
          {t('dialog.save')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
