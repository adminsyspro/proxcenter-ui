'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material'

import { busySx, RefusalText } from './PortalFields'
import type { VdiDesktopRow } from './types'

export interface ServerRemoval {
  server: VdiDesktopRow
  /** `retry`: a fresh one takes its place. */
  action: 'retry' | 'delete'
}

interface Props {
  removal: ServerRemoval | null
  onClose: () => void
  /** Resolves to an error code of the API, or null once the server is on its way out. */
  onRemove: (server: VdiDesktopRow, action: ServerRemoval['action'], force: boolean) => Promise<string | null>
}

/** Before an application server is destroyed: what is lost, then one more question when it cannot tell whether somebody is on it. */
export default function ServerRemovalDialog({ removal, onClose, onRemove }: Props) {
  const t = useTranslations('vdi')
  const [refusal, setRefusal] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Only the answer just shown allows to force: after any other one, the server is asked again.
  const silent = refusal === 'server_silent'
  const recreate = removal?.action === 'retry'

  // Not while the server is asked: the answer is for this one.
  const close = () => {
    if (busy) return
    setRefusal(null)
    onClose()
  }

  const confirm = async () => {
    if (busy || !removal) return
    setBusy(true)
    const code = await onRemove(removal.server, removal.action, silent)
    setBusy(false)
    setRefusal(code)
    if (!code) onClose()
  }

  const verb = () => {
    if (silent) return t(recreate ? 'servers.recreateAnyway' : 'pools.deleteAnyway')
    return t(recreate ? 'servers.recreate' : 'desktops.delete')
  }

  return (
    <Dialog open={!!removal} onClose={close} maxWidth='xs' fullWidth>
      <DialogTitle>{removal ? t(recreate ? 'servers.recreateOf' : 'desktops.deleteTitle', { name: removal.server.name }) : ''}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
        {silent && <Alert severity='warning'>{t('servers.maybeOccupied')}</Alert>}
        {refusal && !silent && <Alert severity='error'><RefusalText code={refusal} /></Alert>}
        <Typography variant='body2'>{t('servers.filesLost')}</Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={busy}>{t('common.cancel')}</Button>
        <Button color='error' variant='contained' aria-disabled={busy || undefined} sx={busySx} onClick={confirm}>{verb()}</Button>
      </DialogActions>
    </Dialog>
  )
}
