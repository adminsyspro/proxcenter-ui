'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material'

import { vdiSend } from './api'
import { ErrorText } from './PortalFields'
import { type VdiDesktopRow } from './types'

interface Props {
  /** The desktop whose certificate is shown; null keeps the dialog closed. */
  desktop: VdiDesktopRow | null
  onClose: () => void
  onAccepted?: () => void
}

interface Fingerprints { current: string; seen: string }

function Fingerprint({ label, value }: { label: string; value: string }) {
  return (
    <Box>
      <Typography variant='caption' sx={{ color: 'text.secondary' }}>{label}</Typography>
      <Typography variant='body2' sx={{ fontFamily: 'monospace', fontSize: '0.75rem', wordBreak: 'break-all' }}>{value}</Typography>
    </Box>
  )
}

/**
 * Accept the certificate a prepared desktop shows now (roadmap#285). Both
 * fingerprints are shown first; the new one comes from the desktop's own agent,
 * so the administrator is asked to compare it, never told it is right.
 */
export default function CertificateDialog({ desktop, onClose, onAccepted }: Props) {
  const t = useTranslations('vdi')
  const [fingerprints, setFingerprints] = useState<Fingerprints | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'read' | 'accept' | null>(null)
  /** An answer for a dialog closed meanwhile is dropped. */
  const turn = useRef(0)
  const id = desktop?.id
  const poolId = desktop?.poolId
  const url = `/api/v1/vdi/pools/${poolId}/desktops/${id}/certificate`

  const read = useCallback(async () => {
    const mine = ++turn.current
    setFingerprints(null)
    setError(null)
    setBusy('read')
    const r = await vdiSend(url, 'POST', { action: 'read' })
    if (mine !== turn.current) return
    setBusy(null)
    if (r.ok === false) setError(r.code)
    else setFingerprints(r.data)
  }, [url])

  useEffect(() => {
    if (id) void read()
    return () => { turn.current++ }
  }, [id, read])

  const accept = async () => {
    const mine = turn.current
    setBusy('accept')
    const r = await vdiSend(url, 'POST', { action: 'accept', seen: fingerprints!.seen })
    if (mine !== turn.current) return
    setBusy(null)
    if (r.ok === false) {
      // What was shown is out of date: read again before accepting anything.
      setFingerprints(null)
      setError(r.code)
      return
    }
    onAccepted?.()
    onClose()
  }

  const changed = !!fingerprints && fingerprints.current !== fingerprints.seen

  return (
    <Dialog open={!!desktop} onClose={() => busy !== 'accept' && onClose()} maxWidth='sm' fullWidth>
      <DialogTitle>{desktop ? t('certificate.title', { name: desktop.name }) : ''}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
        {error && <Alert severity='error'><ErrorText code={error} /></Alert>}
        {busy && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <CircularProgress size={20} />
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('certificate.wait')}</Typography>
          </Box>
        )}
        {fingerprints && !changed && <Typography variant='body2'>{t('certificate.same')}</Typography>}
        {changed && (
          <>
            <Fingerprint label={t('certificate.current')} value={fingerprints.current} />
            <Fingerprint label={t('certificate.seen')} value={fingerprints.seen} />
            <Alert severity='warning'>
              <Typography variant='body2'>{t('certificate.warning')}</Typography>
              <Typography variant='body2' sx={{ mt: 1 }}>{t('certificate.compare')}</Typography>
            </Alert>
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy === 'accept'}>{t('common.cancel')}</Button>
        {error && <Button variant='outlined' onClick={() => void read()}>{t('certificate.reread')}</Button>}
        {changed && <Button color='warning' variant='contained' disabled={!!busy} onClick={accept}>{t('certificate.accept')}</Button>}
      </DialogActions>
    </Dialog>
  )
}
