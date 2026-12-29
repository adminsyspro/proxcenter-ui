'use client'

import { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography,
} from '@mui/material'

import { ROWS_SX } from './OneLine'
import { busySx, RefusalText, signalSx } from './PortalFields'
import { formatDuration, isOff, silentFor, type VdiDesktopRow, type VdiServerSession } from './types'
import { usePaged } from './usePaged'

interface Props {
  /** As the list has it now; null: closed. */
  server: VdiDesktopRow | null
  onClose: () => void
  /** Resolves to an error code of the API, or null once closed. The list is read again either way. */
  onCloseSession: (server: VdiDesktopRow, session: VdiServerSession) => Promise<string | null>
}

/**
 * Who is signed in to an application server, and the way to sign one of them out.
 * To be keyed by server: an answer that comes late is not for the next one.
 */
export default function ServerSessionsDialog({ server, onClose, onCloseSession }: Props) {
  const t = useTranslations('vdi')
  const [leaving, setLeaving] = useState<VdiServerSession | null>(null)
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  const sessions = server && isOff(server) ? [] : server?.server?.info?.sessions
  const { rows, pager } = usePaged(sessions ?? [], 'vdi-server-sessions-pager')
  const silent = server ? silentFor(server) : null

  // Said once: not when it is opened again.
  useEffect(() => {
    setLeaving(null)
    setRefusal(null)
  }, [server?.id])

  const closeSession = async () => {
    if (busy || !server || !leaving) return
    setBusy(true)
    const code = await onCloseSession(server, leaving)
    setBusy(false)
    setLeaving(s => (s === leaving ? null : s))
    setRefusal(code)
  }

  return (
    <>
      <Dialog open={!!server} onClose={onClose} maxWidth='sm' fullWidth aria-labelledby='vdi-server-people'>
        <DialogTitle id='vdi-server-people'>{server?.name ?? ''}</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          {refusal && (
            <Alert severity={refusal === 'session_gone' ? 'info' : 'error'}>
              {refusal === 'server_silent' ? t('servers.closeSilent') : <RefusalText code={refusal} about='server' />}
            </Alert>
          )}
          {silent !== null && <Typography variant='body2' sx={signalSx('warning')}>{t('servers.silentSince', { ago: formatDuration(silent) })}</Typography>}
          {server && rows.length === 0 && (
            <Typography variant='body2' sx={{ py: 3, textAlign: 'center', color: 'text.secondary' }}>{t(sessions ? 'servers.nobody' : 'servers.notSeen')}</Typography>
          )}
          {rows.length > 0 && (
            <Table size='small' sx={ROWS_SX}>
              <TableHead>
                <TableRow>
                  <TableCell>{t('servers.account')}</TableCell>
                  <TableCell sx={{ width: 130 }}>{t('desktops.state')}</TableCell>
                  <TableCell sx={{ width: 180 }} />
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map(s => (
                  <TableRow key={`${s.id}-${s.sid}`} hover>
                    <TableCell><Tooltip title={s.account}><Typography variant='body2' noWrap>{s.account}</Typography></Tooltip></TableCell>
                    <TableCell><Typography variant='body2' noWrap sx={{ color: s.connected ? 'text.primary' : 'text.secondary' }}>{t(s.connected ? 'servers.connected' : 'servers.disconnected')}</Typography></TableCell>
                    <TableCell align='right'>
                      <Button size='small' color='error' sx={{ whiteSpace: 'nowrap' }} aria-label={t('servers.closeSessionOf', { account: s.account })} onClick={() => { setRefusal(null); setLeaving(s) }}>{t('servers.closeSession')}</Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {pager}
        </DialogContent>
        <DialogActions><Button onClick={onClose}>{t('common.close')}</Button></DialogActions>
      </Dialog>

      <Dialog open={!!server && !!leaving} onClose={() => { if (!busy) setLeaving(null) }} maxWidth='xs' fullWidth aria-labelledby='vdi-server-sign-out'>
        <DialogTitle id='vdi-server-sign-out' sx={{ overflowWrap: 'anywhere' }}>{leaving ? t('servers.closeTitle', { account: leaving.account }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}><Typography variant='body2'>{t('servers.closeConfirm')}</Typography></DialogContent>
        <DialogActions>
          <Button onClick={() => setLeaving(null)} disabled={busy}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' aria-disabled={busy || undefined} sx={busySx} onClick={closeSession}>{t('servers.closeSession')}</Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
