'use client'

// Delete one backup (issue #1495): a PBS snapshot read from a PBS connection,
// or a volume of a PVE backup storage (vzdump archive, or a PBS snapshot seen
// through a pbs-type PVE storage). Both routes already exist and enforce their
// own right: backup.delete on the PBS connection, storage.delete on the storage.

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, Typography } from '@mui/material'

import AppDialogTitle from '@/components/ui/AppDialogTitle'
import { useToast } from '@/contexts/ToastContext'
import { storageResourceId, type ClientResourceType } from '@/lib/rbac/clientScope'

export type BackupDeleteTarget =
  | {
      kind: 'pbs'
      pbsId: string
      backupId: string
      namespace?: string | null
      when: string
      location: string
    }
  | {
      kind: 'pve'
      connId: string
      node: string
      storage: string
      volid: string
      when: string
      location: string
    }

export function backupDeleteUrl(target: BackupDeleteTarget): string {
  if (target.kind === 'pbs') {
    const qs = target.namespace ? `?${new URLSearchParams({ ns: target.namespace })}` : ''

    return `/api/v1/pbs/${encodeURIComponent(target.pbsId)}/backups/${encodeURIComponent(target.backupId)}${qs}`
  }

  return `/api/v1/connections/${encodeURIComponent(target.connId)}/nodes/${encodeURIComponent(target.node)}/storage/${encodeURIComponent(target.storage)}/content/${encodeURIComponent(target.volid)}`
}

/**
 * Target of a row of a guest's Backups tab: a PBS snapshot read from a PBS
 * connection, or a vzdump archive of the guest's cluster (`connId`).
 */
export function guestBackupDeleteTarget(backup: any, connId: string | undefined, when: string): BackupDeleteTarget | null {
  if (!backup) return null
  if (backup.source === 'vzdump') {
    if (!connId || !backup.node || !backup.storage || !backup.volid) return null

    return {
      kind: 'pve',
      connId,
      node: String(backup.node),
      storage: String(backup.storage),
      volid: String(backup.volid),
      when,
      location: `${backup.node} / ${backup.storage}`,
    }
  }
  if (!backup.pbsId || !backup.id) return null

  return {
    kind: 'pbs',
    pbsId: String(backup.pbsId),
    backupId: String(backup.id),
    namespace: backup.namespace || null,
    when,
    location: [backup.pbsName || 'PBS', backup.datastore, backup.namespace].filter(Boolean).join(' / '),
  }
}

/** The right the delete route judges for that target, as `hasPermissionOn` arguments. */
export function backupDeleteRight(target: BackupDeleteTarget): [string, ClientResourceType, string] {
  return target.kind === 'pbs'
    ? ['backup.delete', 'pbs', target.pbsId]
    : ['storage.delete', 'storage', storageResourceId(target.connId, target.storage)]
}

export interface DeleteBackupDialogProps {
  target: BackupDeleteTarget | null
  onClose: () => void
  onDeleted: () => void
}

function InfoLine({ label, value }: { label: string; value: string }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minHeight: 28 }}>
      <Typography variant='body2' sx={{ width: 110, flexShrink: 0, opacity: 0.7 }}>{label}</Typography>
      <Typography variant='body2' noWrap sx={{ flex: 1, minWidth: 0, fontWeight: 600 }} title={value}>{value}</Typography>
    </Box>
  )
}

export default function DeleteBackupDialog({ target, onClose, onDeleted }: DeleteBackupDialogProps) {
  const t = useTranslations()
  const toast = useToast()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const close = () => {
    if (working) return
    setError(null)
    onClose()
  }

  const confirm = async () => {
    if (!target) return
    setWorking(true)
    setError(null)
    try {
      const res = await fetch(backupDeleteUrl(target), { method: 'DELETE' })
      const json: { error?: string; pending?: boolean } = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(json?.error || `HTTP ${res.status}`)

        return
      }
      // A PVE deletion task still running after the route's wait.
      if (json?.pending) toast.info(t('backups.deleteBackupPending'))
      else toast.success(t('backups.deleteSuccess'))
      setError(null)
      onDeleted()
      onClose()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setWorking(false)
    }
  }

  return (
    <Dialog open={!!target} onClose={close} maxWidth='sm' fullWidth aria-labelledby='delete-backup-title'>
      <AppDialogTitle onClose={working ? undefined : close} icon={<Box component='i' className='ri-delete-bin-line' sx={{ fontSize: 20, color: 'error.main' }} />}>
        <span id='delete-backup-title'>{t('backups.deleteBackupTitle')}</span>
      </AppDialogTitle>
      {/* MUI drops the top padding of a content right under a title: give the space back. */}
      <DialogContent sx={{ pt: '20px !important' }}>
        {error && <Alert severity='error' sx={{ mb: 2 }}>{error}</Alert>}
        {target && (
          <>
            <InfoLine label={t('common.date')} value={target.when} />
            <InfoLine label={t('backups.deleteBackupLocation')} value={target.location} />
          </>
        )}
        <Alert severity='warning' sx={{ mt: 2 }}>{t('backups.deleteBackupWarning')}</Alert>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={close} disabled={working}>{t('common.cancel')}</Button>
        <Button variant='contained' color='error' onClick={() => void confirm()} disabled={working || !target}
          startIcon={working ? <CircularProgress size={14} color='inherit' /> : <i className='ri-delete-bin-line' />}>
          {t('common.delete')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
