'use client'
import { useCallback, useState } from 'react'
import { Box, Dialog, DialogTitle, IconButton, Tab, Tabs } from '@mui/material'
import { useTranslations } from 'next-intl'
import { DirectAccessPanel } from './DirectAccessPanel'
import { RelayAccessPanel } from './RelayAccessPanel'

export type KubectlAccessMode = 'relay' | 'direct'

/**
 * A user's kubectl access to a cluster, two ways: through ProxCenter's relay
 * (ProxCenter acts as the user, every call checked, its session listed), or
 * straight to the cluster with an account of its own there. Each cluster
 * offers either, both or none.
 */
export function UserAccessDialog({ clusterId, clusterName, onClose, initialMode = 'relay', onOpenSessions }: Readonly<{
  clusterId: string; clusterName: string; onClose: () => void; initialMode?: KubectlAccessMode
  /** Opens the cluster's "kubectl sessions" view, for its administrators. */
  onOpenSessions?: () => void
}>) {
  const t = useTranslations('kubernetes.userAccess')
  const [mode, setMode] = useState<KubectlAccessMode>(initialMode)
  const [busy, setBusy] = useState(false)
  const onBusy = useCallback((b: boolean) => setBusy(b), [])
  const panel = { clusterId, clusterName, onClose, onBusy }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, pb: 0.5 }}>
        <i className='ri-key-2-line' style={{ fontSize: 20 }} />
        <Box sx={{ flex: 1, minWidth: 0 }}>{t('title', { name: clusterName })}</Box>
        <IconButton size='small' onClick={onClose} disabled={busy} aria-label={t('close')}><i className='ri-close-line' /></IconButton>
      </DialogTitle>
      <Tabs value={mode} onChange={(_, v: KubectlAccessMode) => { if (!busy) setMode(v) }} sx={{ px: 3, minHeight: 40 }}>
        <Tab value='relay' label={t('mode.relay')} sx={{ minHeight: 40, textTransform: 'none' }} />
        <Tab value='direct' label={t('mode.direct')} sx={{ minHeight: 40, textTransform: 'none' }} />
      </Tabs>
      {mode === 'relay' ? <RelayAccessPanel {...panel} onOpenSessions={onOpenSessions} /> : <DirectAccessPanel {...panel} />}
    </Dialog>
  )
}
