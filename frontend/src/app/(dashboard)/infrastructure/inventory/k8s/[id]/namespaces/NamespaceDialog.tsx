'use client'
import { useState } from 'react'
import {
  Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, IconButton,
  MenuItem, Select, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { SizeSlider, formatCores, formatMemory } from '@/components/k8s/SizeSlider'
import {
  DEFAULT_REQUESTS, MAX_ANNOTATION_LENGTH, POD_SECURITY_LEVELS, QUOTA_DEFAULTS, cpuToCores, isReservedKey, memoryToMiB, validKey,
  validLabelValue, validNamespaceName, type NamespaceState, type PodSecurityLevel,
} from '@/lib/k8s/namespaces/spec'
import { FormRow, LABEL_WIDTH } from '../../registries/FormRow'

type Row = { key: string; value: string }

const QUOTA_CORES_MARKS = [1, 2, 4, 8, 16, 32, 64]
const QUOTA_MEMORY_MARKS = [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536]
const QUOTA_PODS_MARKS = [10, 20, 50, 100, 200, 500]
/** Label column of the quota sliders, inside the quota row. */
const QUOTA_LABEL_WIDTH = 80
const toRows = (m: Record<string, string> | undefined): Row[] => Object.entries(m ?? {}).map(([key, value]) => ({ key, value }))
const toMap = (rows: Row[]) => Object.fromEntries(rows.filter(r => r.key.trim()).map(r => [r.key.trim(), r.value]))

/** Why a key/value row cannot be sent, or null. */
function rowError(rows: Row[], i: number, value: (v: string) => boolean): 'key' | 'reserved' | 'duplicate' | 'value' | null {
  const { key, value: v } = rows[i]
  const k = key.trim()
  if (!k) return v ? 'key' : null
  if (!validKey(k)) return 'key'
  if (isReservedKey(k)) return 'reserved'
  if (rows.findIndex(r => r.key.trim() === k) !== i) return 'duplicate'
  return value(v) ? null : 'value'
}

function KeyValueRows({ rows, onChange, value, testId }: { rows: Row[]; onChange: (rows: Row[]) => void; value: (v: string) => boolean; testId: string }) {
  const t = useTranslations('kubernetes.namespaces.form')
  const set = (i: number, patch: Partial<Row>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  return (
    <Box data-testid={testId} sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      {rows.map((r, i) => {
        const err = rowError(rows, i, value)
        return (
          <Box key={i} sx={{ display: 'flex', gap: 1, alignItems: 'flex-start' }}>
            <TextField
              size='small' placeholder={t('key')} value={r.key} onChange={e => set(i, { key: e.target.value })} sx={{ flex: 1 }}
              error={err === 'key' || err === 'reserved' || err === 'duplicate'} helperText={err && err !== 'value' ? t(`rowError.${err}`) : undefined}
              slotProps={{ htmlInput: { 'aria-label': t('key') } }}
            />
            <TextField
              size='small' placeholder={t('value')} value={r.value} onChange={e => set(i, { value: e.target.value })} sx={{ flex: 1 }}
              error={err === 'value'} helperText={err === 'value' ? t('rowError.value') : undefined}
              slotProps={{ htmlInput: { 'aria-label': t('value') } }}
            />
            <IconButton size='small' aria-label={t('removeRow')} onClick={() => onChange(rows.filter((_, j) => j !== i))} sx={{ mt: 0.5 }}>
              <i className='ri-close-line' style={{ fontSize: 16 }} />
            </IconButton>
          </Box>
        )
      })}
      <Box>
        <Button size='small' startIcon={<i className='ri-add-line' />} onClick={() => onChange([...rows, { key: '', value: '' }])}>{t('addRow')}</Button>
      </Box>
    </Box>
  )
}

const ERRORS = ['invalid_name', 'invalid_labels', 'invalid_annotations', 'invalid_pod_security', 'invalid_quota', 'conflict', 'forbidden', 'not_found', 'unreachable'] as const

/**
 * Creates a namespace (name, labels, annotations, Pod Security level, quota)
 * or changes one (all but the name, which Kubernetes cannot rename).
 */
export function NamespaceDialog({ clusterId, initial, onClose, onSaved }: {
  clusterId: string
  /** The namespace to change; absent to create one. */
  initial?: NamespaceState
  onClose: () => void
  onSaved: (name: string, quotaError: string | null) => void
}) {
  const t = useTranslations('kubernetes.namespaces.form')
  const editing = !!initial
  const [name, setName] = useState(initial?.name ?? '')
  const [labels, setLabels] = useState<Row[]>(() => toRows(initial?.labels))
  const [annotations, setAnnotations] = useState<Row[]>(() => toRows(initial?.annotations))
  const [podSecurity, setPodSecurity] = useState<PodSecurityLevel | ''>(initial?.podSecurity ?? '')
  const [quotaOn, setQuotaOn] = useState(!!initial?.quota)
  // Whole cores, MiB and pods on sliders; a quota written elsewhere in millicores or G is rounded up.
  const [cores, setCores] = useState(cpuToCores(initial?.quota?.cpu) ?? QUOTA_DEFAULTS.cores)
  const [memoryMiB, setMemoryMiB] = useState(memoryToMiB(initial?.quota?.memory) ?? QUOTA_DEFAULTS.memoryMiB)
  const [pods, setPods] = useState(initial?.quota?.pods ?? QUOTA_DEFAULTS.pods)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const quotaOk = !quotaOn || (cores >= 1 && memoryMiB >= 1 && pods >= 1)
  const nameOk = editing || validNamespaceName(name)
  const rowsOk = labels.every((_, i) => !rowError(labels, i, validLabelValue)) && annotations.every((_, i) => !rowError(annotations, i, v => v.length <= MAX_ANNOTATION_LENGTH))
  const reservedCount = Object.keys(initial?.reserved ?? {}).filter(k => k !== 'pod-security.kubernetes.io/enforce').length

  const submit = async () => {
    setBusy(true)
    setError(null)
    const body = {
      ...(editing ? {} : { name }),
      labels: toMap(labels),
      annotations: toMap(annotations),
      podSecurity: podSecurity || null,
      quota: quotaOn ? { cpu: String(cores), memory: `${memoryMiB}Mi`, pods } : null,
    }
    const url = editing
      ? `/api/v1/k8s/clusters/${clusterId}/namespaces/${encodeURIComponent(initial!.name)}`
      : `/api/v1/k8s/clusters/${clusterId}/namespaces`
    const res = await fetch(url, { method: editing ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
    const answer = await res?.json().catch(() => null)
    setBusy(false)
    if (res?.ok) { onSaved(editing ? initial!.name : name, answer?.quotaError ?? null); return }
    const code = (ERRORS as readonly string[]).includes(answer?.error) ? answer.error : 'generic'
    setError(t(`error.${code}`))
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{editing ? t('editTitle', { name: initial!.name }) : t('createTitle')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mt: 1.5 }}>
          {!editing && (
            <Box>
              <FormRow icon='ri-stack-line' label={t('name')}>
                <TextField
                  size='small' fullWidth autoFocus value={name} onChange={e => setName(e.target.value.trim())}
                  error={!!name && !nameOk} slotProps={{ htmlInput: { 'aria-label': t('name'), maxLength: 63 } }}
                />
              </FormRow>
              {/* Under the field, not inside it: the label stays level with the field. */}
              <Typography variant='caption' color={name && !nameOk ? 'error' : 'text.secondary'} component='div' sx={{ pl: `${LABEL_WIDTH}px`, ml: 2, mt: 0.5 }}>
                {t('nameHelp')}
              </Typography>
            </Box>
          )}
          <FormRow icon='ri-price-tag-3-line' label={t('labels')} top>
            <KeyValueRows rows={labels} onChange={setLabels} value={validLabelValue} testId='ns-labels' />
          </FormRow>
          <FormRow icon='ri-sticky-note-line' label={t('annotations')} top>
            <KeyValueRows rows={annotations} onChange={setAnnotations} value={v => v.length <= MAX_ANNOTATION_LENGTH} testId='ns-annotations' />
          </FormRow>
          {reservedCount > 0 && (
            <Typography variant='caption' color='text.secondary'>{t('reservedKept', { count: reservedCount })}</Typography>
          )}
          <FormRow icon='ri-shield-check-line' label={t('podSecurity')}>
            <Select
              size='small' fullWidth displayEmpty value={podSecurity} onChange={e => setPodSecurity(e.target.value as PodSecurityLevel | '')}
              sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('podSecurity') }}
            >
              <MenuItem value=''>{t('podSecurityNone')}</MenuItem>
              {POD_SECURITY_LEVELS.map(l => <MenuItem key={l} value={l}>{t(`level.${l}`)}</MenuItem>)}
            </Select>
          </FormRow>
          <FormRow icon='ri-pie-chart-line' label={t('quota')} top>
            <FormControlLabel
              control={<Checkbox size='small' checked={quotaOn} onChange={e => setQuotaOn(e.target.checked)} />}
              label={<Typography variant='body2'>{t('quotaOn')}</Typography>}
            />
            {quotaOn && (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, mt: 0.5 }} data-testid='ns-quota'>
                <SizeSlider labelWidth={QUOTA_LABEL_WIDTH} label={t('cpu')} value={cores} min={1} marks={QUOTA_CORES_MARKS} unit='vCPU' onChange={setCores} formatValue={formatCores} />
                <SizeSlider labelWidth={QUOTA_LABEL_WIDTH} label={t('memory')} value={memoryMiB} min={128} marks={QUOTA_MEMORY_MARKS} unit='MB' onChange={setMemoryMiB} formatValue={formatMemory} />
                <SizeSlider labelWidth={QUOTA_LABEL_WIDTH} label={t('pods')} value={pods} min={1} marks={QUOTA_PODS_MARKS} onChange={setPods} formatValue={v => t('podsValue', { count: v })} />
                <Typography variant='caption' color='text.secondary'>{t('quotaHelp', { cpu: DEFAULT_REQUESTS.cpu, memory: DEFAULT_REQUESTS.memory })}</Typography>
              </Box>
            )}
          </FormRow>
        </Box>
        {error && <Alert severity='error' sx={{ mt: 1.5 }}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button
          variant='contained' onClick={() => { void submit() }} disabled={busy || !nameOk || !name || !rowsOk || !quotaOk}
          startIcon={busy ? <K8sSpinner size={14} /> : <i className={editing ? 'ri-save-line' : 'ri-add-line'} />}
        >
          {editing ? t('save') : t('create')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
