'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material'

import { busySx, RefusalText } from './PortalFields'

interface Props {
  open: boolean
  name: string
  onClose: () => void
  /** Resolves to an error code of the API, or null once deleted. */
  onDelete: () => Promise<string | null>
}

/** Before an application is no longer published. To be keyed by opening. */
export default function AppDeleteDialog({ open, name, onClose, onDelete }: Props) {
  const t = useTranslations('vdi')
  const [refusal, setRefusal] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // Not before the answer: it is said here.
  const close = () => { if (!busy) onClose() }

  const confirm = async () => {
    if (busy) return
    setBusy(true)
    const code = await onDelete()
    setBusy(false)
    setRefusal(code)
    if (!code) onClose()
  }

  return (
    <Dialog open={open} onClose={close} maxWidth='xs' fullWidth aria-labelledby='vdi-app-delete'>
      <DialogTitle id='vdi-app-delete' sx={{ overflowWrap: 'anywhere' }}>{t('desktops.deleteTitle', { name })}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
        {refusal && <Alert severity='error'><RefusalText code={refusal} about='app' /></Alert>}
        <Typography variant='body2'>{t('apps.deleteConfirm')}</Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={busy}>{t('common.cancel')}</Button>
        <Button color='error' variant='contained' aria-disabled={busy || undefined} sx={busySx} onClick={confirm}>{t('desktops.delete')}</Button>
      </DialogActions>
    </Dialog>
  )
}
