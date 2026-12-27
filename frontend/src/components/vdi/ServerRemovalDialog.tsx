'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material'

import { busySx, RefusalText } from './PortalFields'
import type { VdiDesktopRow } from './types'

/** `retry`: a fresh one takes its place. */
export type ServerRemovalAction = 'retry' | 'delete'

interface Props {
  /** As the list has it now; null: closed. */
  server: VdiDesktopRow | null
  action: ServerRemovalAction
  onClose: () => void
  /** Resolves to an error code of the API, or null once the server is on its way out. */
  onRemove: (server: VdiDesktopRow, action: ServerRemovalAction, force: boolean) => Promise<string | null>
}

/**
 * Before an application server is destroyed: what is lost, then one more question
 * when it cannot tell whether somebody is on it. To be keyed by server and action:
 * an answer that comes late would allow to force another one.
 */
export default function ServerRemovalDialog({ server, action, onClose, onRemove }: Props) {
  const t = useTranslations('vdi')
  const [refusal, setRefusal] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Only the answer just shown allows to force: after any other one, the server is asked again.
  const silent = refusal === 'server_silent'
  const recreate = action === 'retry'

  // Not while the server is asked: the answer is for this one.
  const close = () => {
    if (busy) return
    setRefusal(null)
    onClose()
  }

  const confirm = async () => {
    if (busy || !server) return
    setBusy(true)
    const code = await onRemove(server, action, silent)
    setBusy(false)
    setRefusal(code)
    if (!code) onClose()
  }

  const verb = () => {
    if (silent) return t(recreate ? 'servers.recreateAnyway' : 'pools.deleteAnyway')
    return t(recreate ? 'servers.recreate' : 'desktops.delete')
  }

  return (
    <Dialog open={!!server} onClose={close} maxWidth='xs' fullWidth>
      <DialogTitle>{server ? t(recreate ? 'servers.recreateOf' : 'desktops.deleteTitle', { name: server.name }) : ''}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
        {silent && <Alert severity='warning'>{t('servers.maybeOccupied')}</Alert>}
        {refusal && !silent && <Alert severity='error'><RefusalText code={refusal} about='server' /></Alert>}
        <Typography variant='body2'>{t('servers.filesLost')}</Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={busy}>{t('common.cancel')}</Button>
        <Button color='error' variant='contained' aria-disabled={busy || undefined} sx={busySx} onClick={confirm}>{verb()}</Button>
      </DialogActions>
    </Dialog>
  )
}
