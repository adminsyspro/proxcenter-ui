'use client'

import { useEffect, useState } from 'react'

import { useLocale, useTranslations } from 'next-intl'
import { Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Divider, IconButton, Typography } from '@mui/material'

import { StatusChip } from '@/components/VmsTable'
import { parseUserAgent } from '@/lib/vdi/userAgent'
import { useSWRFetch } from '@/hooks/useSWRFetch'

import { vdiSend } from './api'
import { sessionDuration } from './overview/shared'
import { closeReasonText, protocolText, vdiErrorText, vdiUserLine, type VdiSessionRow } from './types'

export interface VdiSessionDetail {
  session: VdiSessionRow & { lastSeenAt: string; durationSeconds: number }
  desktop: { id: string; name: string; vmid: number; node: string; poolId: string; poolName: string; power: string }
  user: { email: string; displayName: string | null; realmName: string; realmKind: 'ldap' | 'oidc' }
  portal: { name: string; version: string | null } | null
  client: { ip: string | null; userAgent: string | null; browser: string | null }
  timeline: Array<{ at: string; action: string; label: string }>
}

interface Props {
  /** The session to show; null keeps the dialog closed. */
  sessionId: string | null
  onClose: () => void
  /** Desktops tab on this pool. */
  onViewDesktop: (poolId: string) => void
  /** The session was disconnected: lists refresh. */
  onChanged?: () => void
}

function Line({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: 1.5, alignItems: 'start' }} data-testid={testId}>
      <Typography variant='caption' sx={{ color: 'text.secondary', pt: 0.25 }}>{label}</Typography>
      <Box sx={{ minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

/** Details of one VDI session in a dialog, with the admin "Disconnect" for an open one (roadmap#285). */
export default function SessionDialog({ sessionId, onClose, onViewDesktop, onChanged }: Props) {
  const t = useTranslations('vdi')
  const locale = useLocale()
  const detail = useSWRFetch<{ data: VdiSessionDetail }>(sessionId ? `/api/v1/vdi/sessions/${sessionId}` : null, { refreshInterval: 10_000 })
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const d = detail.data?.data

  // A disconnect answered 404 because the session ended meanwhile: once the refreshed detail shows it ended, there is nothing left to report.
  useEffect(() => { if (error === 'not_found' && d?.session.endedAt) setError(null) }, [error, d?.session.endedAt])

  const disconnect = async () => {
    if (!sessionId) return
    setBusy(true)
    const r = await vdiSend(`/api/v1/vdi/sessions/${sessionId}/disconnect`, 'POST')
    setBusy(false)
    setConfirm(false)
    if (r.ok === false) {
      setError(r.code)
      // 404: the session was closed meanwhile; show what it is now.
      if (r.code === 'not_found') { await detail.mutate(); onChanged?.() }
      return
    }
    setError(null)
    await detail.mutate()
    onChanged?.()
  }

  const close = () => { setError(null); setConfirm(false); onClose() }
  const when = (iso: string) => new Date(iso).toLocaleString(locale)
  const open = !!d && !d.session.endedAt
  /** What was opened on a server of applications, which is never given to anybody; none on a desktop. */
  const apps = d?.session.apps ?? []
  const onServer = apps.length > 0
  const parsed = d ? parseUserAgent(d.client.userAgent) : null
  const browser = parsed
    ? (parsed.os ? t('sessions.detail.browserLine', { name: parsed.name, version: parsed.version, os: parsed.os }) : `${parsed.name} ${parsed.version}`)
    : null
  const eventLabel = (e: { action: string; label: string }) => {
    const key = `sessions.detail.events.${e.action.replace(/^vdi\./, '').replace(/\./g, '_')}`
    return t.has(key as any) ? t(key as any) : e.label
  }

  return (
    <Dialog open={!!sessionId} onClose={close} maxWidth='sm' fullWidth PaperProps={{ 'data-testid': 'vdi-session-dialog' } as any}>
      <DialogTitle sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
        <Box component='span' sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d?.desktop.name ?? t('sessions.detail.title')}</Box>
        {d && (
          <Chip size='small' color={open ? 'success' : 'default'} label={open ? t('overview.inProgress') : t('overview.ended')} sx={{ height: 20, fontSize: '0.65rem', fontWeight: 600 }} />
        )}
        <Box sx={{ flex: 1 }} />
        <IconButton size='small' onClick={close} aria-label={t('common.close')}><i className='ri-close-line' /></IconButton>
      </DialogTitle>
      <DialogContent dividers sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {!d && !detail.error && <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress size={24} /></Box>}
        {!d && detail.error && <Alert severity='error'>{t('sessions.detail.loadError')}</Alert>}
        {error && <Alert severity='error' onClose={() => setError(null)}>{vdiErrorText(t as any, error)}</Alert>}
        {d && (
          <>
            <Line label={t('desktops.user')}>
              <Typography variant='body2' sx={{ wordBreak: 'break-word' }}>{vdiUserLine({ email: d.user.email, realmKind: d.user.realmKind, realmName: d.user.realmName })}</Typography>
              {d.user.displayName && <Typography variant='caption' sx={{ color: 'text.secondary' }}>{d.user.displayName}</Typography>}
            </Line>
            <Line label={t(onServer ? 'servers.name' : 'sessions.detail.desktop')}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                <Typography variant='body2' sx={{ wordBreak: 'break-word' }}>{`${d.desktop.name} · #${d.desktop.vmid} · ${d.desktop.node} · ${d.desktop.poolName}`}</Typography>
                <StatusChip status={d.desktop.power} />
              </Box>
              <Button size='small' sx={{ mt: 0.5, ml: -1 }} startIcon={<i className='ri-computer-line' />} onClick={() => onViewDesktop(d.desktop.poolId)}>{t(onServer ? 'sessions.detail.viewServer' : 'sessions.detail.viewDesktop')}</Button>
            </Line>
            {onServer && <Line label={t('pools.types.apps')}><Typography variant='body2' sx={{ wordBreak: 'break-word' }}>{apps.join(', ')}</Typography></Line>}
            <Line label={t('sessions.detail.connection')}>
              <Typography variant='body2' sx={{ wordBreak: 'break-word' }}>
                {[protocolText(t as any, d.session.protocol), d.portal ? [d.portal.name, d.portal.version].filter(Boolean).join(' ') : null, d.client.ip].filter(Boolean).join(' · ')}
              </Typography>
            </Line>
            <Line label={t('sessions.detail.browser')}><Typography variant='body2' sx={{ wordBreak: 'break-word' }}>{browser ?? d.client.browser ?? '-'}</Typography></Line>
            <Line label={t('sessions.started')}><Typography variant='body2'>{when(d.session.startedAt)}</Typography></Line>
            <Line label={t('sessions.detail.ended')}><Typography variant='body2'>{d.session.endedAt ? when(d.session.endedAt) : '-'}</Typography></Line>
            <Line label={t('sessions.duration')}><Typography variant='body2'>{sessionDuration(t as any, d.session.durationSeconds)}</Typography></Line>
            {d.session.endedAt && (
              <Line label={t('sessions.detail.reason')}>
                <Typography variant='body2'>{d.session.closeReason ? closeReasonText(t as any, d.session.closeReason) : '-'}</Typography>
              </Line>
            )}
            <Divider />
            <Typography variant='subtitle2' sx={{ fontWeight: 600 }}>{t('sessions.detail.timeline')}</Typography>
            {d.timeline.length === 0
              ? <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('sessions.detail.noEvents')}</Typography>
              : (
                <Box component='ul' sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 1 }} data-testid='vdi-session-timeline'>
                  {d.timeline.map((e, i) => (
                    <Box component='li' key={`${e.at}-${i}`} sx={{ display: 'grid', gridTemplateColumns: '150px 1fr', gap: 1.5 }}>
                      <Typography variant='caption' sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>{when(e.at)}</Typography>
                      <Typography variant='body2'>{eventLabel(e)}</Typography>
                    </Box>
                  ))}
                </Box>
              )}
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>{t('common.close')}</Button>
        {open && (
          <Button color='error' variant='outlined' startIcon={<i className='ri-shut-down-line' />} onClick={() => setConfirm(true)}>{t('sessions.detail.disconnect')}</Button>
        )}
      </DialogActions>

      <Dialog open={confirm} onClose={() => !busy && setConfirm(false)} maxWidth='xs' fullWidth>
        <DialogTitle>{t('sessions.detail.disconnectTitle', { name: d?.desktop.name ?? '' })}</DialogTitle>
        <DialogContent><Typography variant='body2'>{t(onServer ? 'sessions.detail.disconnectServer' : 'sessions.detail.disconnectConfirm')}</Typography></DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirm(false)} disabled={busy}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' disabled={busy} onClick={disconnect}>{t('sessions.detail.disconnect')}</Button>
        </DialogActions>
      </Dialog>
    </Dialog>
  )
}
