'use client'
import { useCallback, useState } from 'react'
import dynamic from 'next/dynamic'
import { Alert, Box, Button, Dialog, DialogContent, DialogTitle, IconButton, MenuItem, Select, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import type { ResourceListItem } from '@/lib/k8s/types'
import { SHELLS, containerCanOpen, containersOf, firstOpenable, podErrorKey, shellOf, type PodShells } from './podAccessUi'

const XTermShell = dynamic(() => import('@/components/xterm/XTermShell'), { ssr: false })

const LABEL_WIDTH = 130

function Line({ icon, label, children }: { icon: string; label: string; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minHeight: 40 }}>
      <i className={icon} style={{ fontSize: 16, opacity: 0.75, width: 18 }} />
      <Typography variant="body2" sx={{ color: 'text.secondary', width: LABEL_WIDTH, flexShrink: 0 }}>{label}</Typography>
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

/** A shell in one of the pod's containers, carried by ws-proxy. */
export function PodTerminalDialog({ clusterId, pod, shells, onClose }: { clusterId: string; pod: ResourceListItem; shells?: PodShells; onClose: () => void }) {
  const t = useTranslations('kubernetes.podAccess')
  const containers = containersOf(pod)
  const shellFor = (c: string) => (shellOf(shells, pod, c) === 'bash' ? 'bash' : 'sh')
  const [container, setContainer] = useState(() => firstOpenable('terminal', pod, shells))
  const [shell, setShell] = useState<string>(() => shellFor(container))
  const [session, setSession] = useState<{ id: string; label: string } | null>(null)
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /** A new session of the chosen container and shell: its id, or the error key. */
  const createSession = useCallback(async (): Promise<{ id?: string; error?: string }> => {
    const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ namespace: pod.namespace, pod: pod.name, container, shell }),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    if (!res?.ok || typeof body?.sessionId !== 'string') return { error: podErrorKey(body?.error) }
    return { id: body.sessionId }
  }, [clusterId, pod.namespace, pod.name, container, shell])

  // A reconnection (and React's double mount in dev) needs a session of its own.
  const openSession = useCallback(async () => {
    const r = await createSession()
    if (!r.id) throw new Error(t(`error.${r.error ?? 'failed'}`))
    return r.id
  }, [createSession, t])

  const open = async () => {
    setOpening(true)
    setError(null)
    const r = await createSession()
    setOpening(false)
    if (!r.id) { setError(r.error ?? 'failed'); return }
    setSession({ id: r.id, label: `${pod.name} / ${container} (${shell})` })
  }

  return (
    <Dialog open onClose={onClose} maxWidth={session ? 'lg' : 'sm'} fullWidth slotProps={{ paper: { sx: { height: session ? '80vh' : 'auto' } } }}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className="ri-terminal-box-line" />
        {t('terminal.title', { name: pod.name })}
        <Box sx={{ flex: 1 }} />
        {session && (
          <Button size="small" startIcon={<i className="ri-restart-line" />} onClick={() => setSession(null)}>{t('terminal.newSession')}</Button>
        )}
        <IconButton size="small" onClick={onClose} aria-label={t('close')}><i className="ri-close-line" /></IconButton>
      </DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 1, minHeight: 0 }}>
        {session ? (
          <Box sx={{ flex: 1, minHeight: 0, borderRadius: 1, overflow: 'hidden' }}>
            <XTermShell key={session.id} sessionId={session.id} host={session.label} wsRoute="k8s-exec" openSession={openSession} />
          </Box>
        ) : (
          <>
            <Line icon="ri-stack-line" label={t('namespace')}><Typography variant="body2">{pod.namespace}</Typography></Line>
            <Line icon="ri-box-3-line" label={t('container')}>
              <Select size="small" value={container} onChange={e => { const c = String(e.target.value); setContainer(c); setShell(shellFor(c)) }} sx={{ ...SMALL_SELECT_SX }} fullWidth inputProps={{ 'aria-label': t('container') }}>
                {containers.map(c => {
                  const usable = containerCanOpen('terminal', shellOf(shells, pod, c))
                  return <MenuItem key={c} value={c} disabled={!usable}>{usable ? c : t('noShellOption', { name: c })}</MenuItem>
                })}
              </Select>
            </Line>
            <Line icon="ri-terminal-line" label={t('terminal.shell')}>
              <Select size="small" value={shell} onChange={e => setShell(String(e.target.value))} sx={{ ...SMALL_SELECT_SX }} fullWidth inputProps={{ 'aria-label': t('terminal.shell') }}>
                {SHELLS.map(s => <MenuItem key={s} value={s}>{s}</MenuItem>)}
              </Select>
            </Line>
            <Alert severity="info" sx={{ mt: 1 }}>{t('terminal.explain')}</Alert>
            {error && <Alert severity="error">{t(`error.${error}`, { shell })}</Alert>}
            <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, pt: 1 }}>
              <Button onClick={onClose}>{t('cancel')}</Button>
              <Button variant="contained" disabled={!container || opening} onClick={() => { void open() }} startIcon={<i className="ri-terminal-box-line" />}>
                {t('terminal.open')}
              </Button>
            </Box>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
