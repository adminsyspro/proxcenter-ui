'use client'
import { useState } from 'react'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Select, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { PRESETS, validCidr, type Preset } from '@/lib/k8s/network/presets'
import { FormRow } from '../../registries/FormRow'
import { parsePorts, writeErrorKey } from './networkUi'

/**
 * One inbound rule of a namespace, among the common ones: deny everything,
 * the namespace itself, its project, the ingress controller, addresses on
 * some ports. Each is one NetworkPolicy ProxCenter writes and labels as its
 * own; a rule written again replaces it. Under an active project isolation,
 * which already lets in the namespace, its project and the system namespaces,
 * only an address rule adds something: rules add up, none takes away what
 * another lets in.
 */
export function NetworkRuleDialog({ clusterId, namespace, inProject, hasIngress, isolated = false, onClose, onSaved }: {
  clusterId: string
  namespace: string
  inProject: boolean
  hasIngress: boolean
  /** The namespace's project isolation is in place: every rule but an address one is already covered by it. */
  isolated?: boolean
  onClose: () => void
  onSaved: () => void
}) {
  const t = useTranslations('kubernetes.policies.network')
  const [preset, setPreset] = useState<Preset>('deny-all')
  const [cidr, setCidr] = useState('')
  const [ports, setPorts] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const parsedPorts = parsePorts(ports)
  const unavailable = (p: Preset) => (p === 'same-project' && !inProject) || (p === 'from-ingress' && !hasIngress)
  const covered = isolated && preset !== 'cidr'
  const ready = !unavailable(preset) && (preset !== 'cidr' || (validCidr(cidr.trim()) && parsedPorts !== null))

  const submit = async () => {
    setBusy(true)
    setError(null)
    const body = { namespace, preset, ...(preset === 'cidr' ? { cidr: cidr.trim(), ports: parsedPorts } : {}) }
    const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/policies/network`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).catch(() => null)
    const answer = await res?.json().catch(() => null)
    setBusy(false)
    if (res?.ok) { onSaved(); return }
    setError(t(`writeError.${writeErrorKey(answer?.error)}`))
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t('addTitle', { namespace })}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 1.5 }}>
          <FormRow icon='ri-shield-flash-line' label={t('preset.label')}>
            <Select
              size='small' fullWidth value={preset} onChange={e => setPreset(e.target.value as Preset)} sx={SMALL_SELECT_SX}
              inputProps={{ 'aria-label': t('preset.label') }}
            >
              {PRESETS.map(p => <MenuItem key={p} value={p} disabled={unavailable(p)}>{t(`preset.${p}.name`)}</MenuItem>)}
            </Select>
          </FormRow>
          <Typography variant='caption' sx={{ color: 'text.secondary' }} component='div'>{t(`preset.${preset}.desc`)}</Typography>
          {preset === 'cidr' && (
            <>
              <FormRow icon='ri-global-line' label={t('cidr')}>
                <TextField
                  size='small' fullWidth value={cidr} onChange={e => setCidr(e.target.value)} placeholder='10.0.0.0/8'
                  error={!!cidr.trim() && !validCidr(cidr.trim())} slotProps={{ htmlInput: { 'aria-label': t('cidr') } }}
                />
              </FormRow>
              <FormRow icon='ri-door-open-line' label={t('ports')}>
                <TextField
                  size='small' fullWidth value={ports} onChange={e => setPorts(e.target.value)} placeholder='443, 53/UDP'
                  error={parsedPorts === null} helperText={t('portsHelp')} slotProps={{ htmlInput: { 'aria-label': t('ports') } }}
                />
              </FormRow>
            </>
          )}
          {covered
            ? <Alert severity='info' data-testid='rule-covered'>{t('coveredByIsolation')}</Alert>
            : <Typography variant='caption' sx={{ color: 'text.secondary' }} component='div'>{t('isolatesHelp')}</Typography>}
        </Box>
        {error && <Alert severity='error' sx={{ mt: 1.5 }}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button
          variant='contained' onClick={() => { void submit() }} disabled={busy || !ready}
          startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-add-line' />}
        >
          {t('write')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
