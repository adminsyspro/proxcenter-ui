'use client'
import { useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Switch, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { MemberExposure } from '@/lib/k8s/projects/exposure'
import type { ExposurePolicy } from './useProjects'
import { FormRow, LABEL_WIDTH } from '../../registries/FormRow'

const KINDS = [
  { key: 'loadBalancer', icon: 'ri-share-forward-line' },
  { key: 'nodePort', icon: 'ri-door-open-line' },
] as const

/**
 * Which Service exposures the members of the cluster's projects may ask for
 * when they deploy through ProxCenter, and through kubectl and Helm too once
 * the Kyverno rule that follows it is on (`policy`). An administrator of the
 * cluster only.
 */
export function MemberExposureDialog({ clusterId, value, policy = 'off', onClose, onSaved }: {
  clusterId: string
  value: MemberExposure
  policy?: ExposurePolicy
  onClose: () => void
  onSaved: () => void
}) {
  const t = useTranslations('kubernetes.projects.exposure')
  const [draft, setDraft] = useState<MemberExposure>(value)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [syncFailed, setSyncFailed] = useState(false)
  const unchanged = draft.nodePort === value.nodePort && draft.loadBalancer === value.loadBalancer

  const save = async () => {
    setBusy(true)
    setError(false)
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/projects/exposure`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft) }).catch(() => null)
    setBusy(false)
    if (res?.ok) return onSaved()
    // The cluster's rule could not be written: nothing was saved, and it is said why.
    const body = await res?.json().catch(() => null)
    if (body?.error === 'policy_sync_failed') setSyncFailed(true)
    else setError(true)
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t('title')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 0.5 }}>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('intro')}</Typography>
          {KINDS.map(k => (
            <Box key={k.key}>
              <FormRow icon={k.icon} label={t(`${k.key}.label`)}>
                <Switch size='small' checked={draft[k.key]} onChange={e => setDraft({ ...draft, [k.key]: e.target.checked })} slotProps={{ input: { 'aria-label': t(`${k.key}.label`) } }} />
              </FormRow>
              <Typography variant='caption' component='div' sx={{ color: 'text.secondary', pl: `${LABEL_WIDTH}px`, ml: 2 }}>{t(`${k.key}.help`)}</Typography>
            </Box>
          ))}
          <Alert severity='info'>{t(policy === 'off' ? 'scope' : `scope${policy}`)}</Alert>
          {error && <Alert severity='error'>{t('error')}</Alert>}
          {syncFailed && <Alert severity='warning'>{t('syncFailed')}</Alert>}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant='contained' onClick={() => { void save() }} disabled={busy || unchanged} startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-save-line' />}>{t('save')}</Button>
      </DialogActions>
    </Dialog>
  )
}
