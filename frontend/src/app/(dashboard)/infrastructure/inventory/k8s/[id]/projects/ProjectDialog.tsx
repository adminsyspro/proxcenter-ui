'use client'
import { useState } from 'react'
import {
  Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { QUOTA_DEFAULTS, cpuToCores, memoryToMiB, validNamespaceName } from '@/lib/k8s/namespaces/spec'
import { MAX_PROJECT_DESCRIPTION, type ProjectSummary } from '@/lib/k8s/projects/spec'
import { FormRow, LABEL_WIDTH } from '../../registries/FormRow'
import { QuotaSliders } from '../namespaces/QuotaSliders'

const ERRORS = ['invalid_name', 'invalid_description', 'invalid_quota', 'invalid_network_isolation', 'conflict', 'forbidden', 'project_not_found'] as const

/**
 * Creates a project, or changes one: its name, description, the quota of the
 * namespaces created in it, and its network isolation (on for a new project).
 * `onSaved` gets the namespaces whose isolation the cluster refused.
 */
export function ProjectDialog({ clusterId, initial, onClose, onSaved }: {
  clusterId: string
  initial?: ProjectSummary
  onClose: () => void
  onSaved: (networkErrors: string[]) => void
}) {
  const t = useTranslations('kubernetes.projects.form')
  const editing = !!initial
  const [name, setName] = useState(initial?.name ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [quotaOn, setQuotaOn] = useState(!!initial?.quota)
  const [quota, setQuota] = useState(() => ({
    cores: cpuToCores(initial?.quota?.cpu) ?? QUOTA_DEFAULTS.cores,
    memoryMiB: memoryToMiB(initial?.quota?.memory) ?? QUOTA_DEFAULTS.memoryMiB,
    pods: initial?.quota?.pods ?? QUOTA_DEFAULTS.pods,
  }))
  const [isolation, setIsolation] = useState(initial?.networkIsolation ?? true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const nameOk = validNamespaceName(name)

  const submit = async () => {
    setBusy(true)
    setError(null)
    const body = {
      name,
      description: description.trim() || null,
      quota: quotaOn ? { cpu: String(quota.cores), memory: `${quota.memoryMiB}Mi`, pods: quota.pods } : null,
      networkIsolation: isolation,
    }
    const url = editing
      ? `/api/v1/k8s/clusters/${clusterId}/projects/${encodeURIComponent(initial!.id)}`
      : `/api/v1/k8s/clusters/${clusterId}/projects`
    const res = await fetch(url, { method: editing ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
    const answer = await res?.json().catch(() => null)
    setBusy(false)
    if (res?.ok) { onSaved(Array.isArray(answer?.networkErrors) ? answer.networkErrors.map((e: { namespace: string }) => e.namespace) : []); return }
    setError(t(`error.${(ERRORS as readonly string[]).includes(answer?.error) ? answer.error : 'generic'}`))
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{editing ? t('editTitle', { name: initial!.name }) : t('createTitle')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 1.5 }}>
          <Box>
            <FormRow icon='ri-folders-line' label={t('name')}>
              <TextField
                size='small' fullWidth autoFocus value={name} onChange={e => setName(e.target.value.trim())}
                error={!!name && !nameOk} slotProps={{ htmlInput: { 'aria-label': t('name'), maxLength: 63 } }}
              />
            </FormRow>
            <Typography variant='caption' component='div' sx={{ color: name && !nameOk ? 'error.main' : 'text.secondary', pl: `${LABEL_WIDTH}px`, ml: 2, mt: 0.5 }}>
              {t('nameHelp')}
            </Typography>
          </Box>
          <FormRow icon='ri-sticky-note-line' label={t('description')}>
            <TextField
              size='small' fullWidth value={description} onChange={e => setDescription(e.target.value)}
              slotProps={{ htmlInput: { 'aria-label': t('description'), maxLength: MAX_PROJECT_DESCRIPTION } }}
            />
          </FormRow>
          <FormRow icon='ri-pie-chart-line' label={t('quota')} top>
            <FormControlLabel
              control={<Checkbox size='small' checked={quotaOn} onChange={e => setQuotaOn(e.target.checked)} />}
              label={<Typography variant='body2'>{t('quotaOn')}</Typography>}
            />
            {quotaOn && <QuotaSliders value={quota} onChange={setQuota} testId='project-quota' />}
            <Typography variant='caption' component='div' sx={{ color: 'text.secondary', mt: 0.5 }}>{t('quotaHelp')}</Typography>
          </FormRow>
          <FormRow icon='ri-shield-flash-line' label={t('isolation')} top>
            <FormControlLabel
              control={<Checkbox size='small' checked={isolation} onChange={e => setIsolation(e.target.checked)} />}
              label={<Typography variant='body2'>{t('isolationOn')}</Typography>}
            />
            <Typography variant='caption' component='div' sx={{ color: 'text.secondary', mt: 0.5 }}>
              {editing && initial!.networkIsolation !== isolation && initial!.namespaces.length > 0
                ? t(isolation ? 'isolationApplyNow' : 'isolationRemoveNow', { count: initial!.namespaces.length })
                : t('isolationHelp')}
            </Typography>
          </FormRow>
        </Box>
        {error && <Alert severity='error' sx={{ mt: 1.5 }}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button
          variant='contained' onClick={() => { void submit() }} disabled={busy || !nameOk}
          startIcon={busy ? <K8sSpinner size={14} /> : <i className={editing ? 'ri-save-line' : 'ri-add-line'} />}
        >
          {editing ? t('save') : t('create')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
