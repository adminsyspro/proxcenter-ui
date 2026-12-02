'use client'
import { useState } from 'react'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'

const KNOWN_ERRORS = ['not_found', 'foreign_policy', 'conflict', 'forbidden']

/** Confirms, then removes a NetworkPolicy ProxCenter applied ("namespace/name"). */
export function RemovePolicyDialog({ clusterId, policy, workload, onClose, onRemoved }: {
  clusterId: string
  /** "namespace/name". */
  policy: string
  workload: string
  onClose: () => void
  onRemoved: () => void
}) {
  const t = useTranslations('kubernetes.traffic.policy')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const at = policy.indexOf('/')
  const namespace = policy.slice(0, at)
  const name = policy.slice(at + 1)

  const remove = async () => {
    setBusy(true)
    setError(null)
    const q = new URLSearchParams({ namespace, name })
    const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/traffic/policy?${q}`, { method: 'DELETE' }).catch(() => null)
    const body = res ? await res.json().catch(() => null) : null
    setBusy(false)
    if (!res?.ok) {
      const code = body?.error
      setError(KNOWN_ERRORS.includes(code) ? code : 'unreachable')
      return
    }
    onRemoved()
    onClose()
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className="ri-delete-bin-line" />
        {t('removeTitle', { name })}
      </DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
        <Typography variant="body2">{t('removeText', { workload, namespace })}</Typography>
        {error && <Alert severity="error">{t(`removeError.${error}`)}</Alert>}
      </DialogContent>
      <DialogActions sx={{ px: 3 }}>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant="contained" color="error" disabled={busy} onClick={() => void remove()} startIcon={busy ? <K8sSpinner size={14} /> : undefined}>
          {t('remove')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
