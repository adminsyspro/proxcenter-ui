'use client'
import { useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Switch, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { MemberExposure } from '@/lib/k8s/projects/exposure'
import { FormRow, LABEL_WIDTH } from '../../registries/FormRow'

const KINDS = [
  { key: 'loadBalancer', icon: 'ri-share-forward-line' },
  { key: 'nodePort', icon: 'ri-door-open-line' },
] as const

/**
 * Which Service exposures the members of the cluster's projects may ask for
 * when they deploy through ProxCenter. An administrator of the cluster only.
 */
export function MemberExposureDialog({ clusterId, value, onClose, onSaved }: {
  clusterId: string
  value: MemberExposure
  onClose: () => void
  onSaved: () => void
}) {
  const t = useTranslations('kubernetes.projects.exposure')
  const [draft, setDraft] = useState<MemberExposure>(value)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const unchanged = draft.nodePort === value.nodePort && draft.loadBalancer === value.loadBalancer

  const save = async () => {
    setBusy(true)
    setError(false)
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/projects/exposure`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft) }).catch(() => null)
    setBusy(false)
    if (res?.ok) onSaved()
    else setError(true)
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t('title')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 0.5 }}>
          <Typography variant='body2' color='text.secondary'>{t('intro')}</Typography>
          {KINDS.map(k => (
            <Box key={k.key}>
              <FormRow icon={k.icon} label={t(`${k.key}.label`)}>
                <Switch size='small' checked={draft[k.key]} onChange={e => setDraft({ ...draft, [k.key]: e.target.checked })} slotProps={{ input: { 'aria-label': t(`${k.key}.label`) } }} />
              </FormRow>
              <Typography variant='caption' color='text.secondary' component='div' sx={{ pl: `${LABEL_WIDTH}px`, ml: 2 }}>{t(`${k.key}.help`)}</Typography>
            </Box>
          ))}
          <Alert severity='info'>{t('scope')}</Alert>
          {error && <Alert severity='error'>{t('error')}</Alert>}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant='contained' onClick={() => { void save() }} disabled={busy || unchanged} startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-save-line' />}>{t('save')}</Button>
      </DialogActions>
    </Dialog>
  )
}
