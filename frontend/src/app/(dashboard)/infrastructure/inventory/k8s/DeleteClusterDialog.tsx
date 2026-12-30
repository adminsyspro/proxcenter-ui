'use client'
import { useEffect, useState } from 'react'
import { Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle, FormControlLabel, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { CommandsBlock } from '@/components/k8s/CommandsBlock'
import type { K8sClusterRow } from './ClusterCard'

interface Volume { pv: string; namespace: string; claim: string; size: string; storage: string; volume: string }

/** The query of the deletion: the VMs, then their volumes, only when ticked. */
export function deleteQuery(destroyNodes: boolean, deleteVolumes: boolean): string {
  if (!destroyNodes) return ''
  return deleteVolumes ? '?destroyNodes=true&deleteVolumes=true' : '?destroyNodes=true'
}

/**
 * The server kept the cluster and its node mapping so the destroy can be
 * retried; name the VMs that failed. When a VM was refused before anything
 * was touched, the others are reported as kept.
 */
function conflictMessage(t: (key: string) => string, body: any): string {
  const results: { status?: string; vmid: number }[] = Array.isArray(body?.results) ? body.results : []
  const failed = results.filter(r => r?.status === 'error').map(r => r.vmid)
  const key = results.some(r => r?.status === 'kept') ? 'kubernetes.delete.destroyRefused' : 'kubernetes.delete.destroyFailed'
  return t(key) + (failed.length > 0 ? ` (VMID: ${failed.join(', ')})` : '')
}

/**
 * Removes a cluster from ProxCenter, and for one it deployed, optionally its
 * VMs. The volumes the Proxmox CSI driver made survive the VMs: they are
 * listed, and deleted too only when ticked. What could not be removed from
 * Proxmox is shown with the commands that remove it.
 */
export default function DeleteClusterDialog({ cluster, canProvision, onClose, onDeleted }: {
  cluster: Pick<K8sClusterRow, 'id' | 'name' | 'source'>
  canProvision: boolean
  onClose: () => void
  onDeleted: () => void
}) {
  const t = useTranslations()
  const [destroyNodes, setDestroyNodes] = useState(false)
  const [deleteVolumes, setDeleteVolumes] = useState(false)
  const [volumes, setVolumes] = useState<Volume[] | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [leftovers, setLeftovers] = useState<{ items: string[]; commands: string[]; clusterCommands?: string[] } | null>(null)
  const deployed = cluster.source === 'deployed' && canProvision

  useEffect(() => {
    if (!destroyNodes) return
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(cluster.id)}/infra/volumes`, { signal: ac.signal })
      .then(r => (r.ok ? r.json() : { volumes: [] }))
      .then((body: { volumes?: Volume[] }) => setVolumes(body.volumes ?? []))
      .catch(() => undefined)
    return () => ac.abort()
  }, [destroyNodes, cluster.id])

  async function remove() {
    setDeleting(true)
    setError(null)
    try {
      const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(cluster.id)}${deleteQuery(destroyNodes, deleteVolumes)}`, { method: 'DELETE' })
      const body = await res.json().catch(() => null)
      if (res.ok) {
        onDeleted()
        if (body?.leftovers?.items?.length) setLeftovers(body.leftovers)
        else onClose()
      } else if (res.status === 409) {
        setError(conflictMessage(t, body))
      } else {
        setError(t('common.error'))
      }
    } catch {
      setError(t('common.error'))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <Dialog open onClose={() => { if (!deleting) onClose() }} maxWidth="xs" fullWidth>
      <DialogTitle>{t('common.delete')}</DialogTitle>
      <DialogContent>
        {leftovers ? (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            {leftovers.items.includes('volumes_unknown') && <Alert severity="warning">{t('kubernetes.delete.volumesUnknown')}</Alert>}
            {leftovers.commands.length > 0 && (
              <>
                <Typography variant="body2">{t('kubernetes.delete.leftovers')}</Typography>
                <CommandsBlock commands={leftovers.commands} />
              </>
            )}
            {leftovers.items.includes('relay_bindings') && <Alert severity="warning">{t('kubernetes.delete.relayBindingsLeft')}</Alert>}
            {(leftovers.clusterCommands?.length ?? 0) > 0 && (
              <>
                <Typography variant="body2">{t('kubernetes.delete.clusterLeftovers')}</Typography>
                <CommandsBlock commands={leftovers.clusterCommands!} />
              </>
            )}
          </Box>
        ) : (
          <>
            <DialogContentText>{t('kubernetes.delete.confirm')}</DialogContentText>
            {deployed && (
              <>
                <FormControlLabel
                  sx={{ mt: 1.5, mr: 0 }}
                  control={<Checkbox checked={destroyNodes} onChange={e => setDestroyNodes(e.target.checked)} disabled={deleting} />}
                  label={t('kubernetes.delete.destroyNodes', { count: 0 })}
                />
                {destroyNodes && <Alert severity="warning" sx={{ mt: 1 }}>{t('kubernetes.delete.destroyNodesWarn')}</Alert>}
                {destroyNodes && volumes && volumes.length > 0 && (
                  <Box sx={{ mt: 1.5, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                    <Typography variant="body2">{t('kubernetes.delete.volumes', { count: volumes.length })}</Typography>
                    {volumes.map(v => (
                      <Box key={v.pv} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <Box component="i" className="ri-database-2-line" sx={{ color: 'text.secondary' }} />
                        <Typography variant="body2">{`${v.namespace}/${v.claim}`}</Typography>
                        <Typography variant="caption" sx={{ color: 'text.secondary' }}>{`${v.size} · ${v.storage}`}</Typography>
                      </Box>
                    ))}
                    <FormControlLabel
                      sx={{ mr: 0 }}
                      control={<Checkbox checked={deleteVolumes} onChange={e => setDeleteVolumes(e.target.checked)} disabled={deleting} />}
                      label={t('kubernetes.delete.deleteVolumes')}
                    />
                  </Box>
                )}
              </>
            )}
            {error && <Alert severity="error" sx={{ mt: 1.5 }}>{error}</Alert>}
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={deleting}>{leftovers ? t('common.close') : t('common.cancel')}</Button>
        {!leftovers && (
          <Button color="error" variant="contained" onClick={remove} disabled={deleting} startIcon={deleting ? <K8sSpinner size={16} /> : undefined}>
            {t('common.delete')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}
