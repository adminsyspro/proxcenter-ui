'use client'
import { useEffect, useState } from 'react'
import {
  Alert, Autocomplete, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControl, FormControlLabel, InputLabel, MenuItem, Select, Slider, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import type { BackupTargetView } from '@/lib/backups/targets'
import type { VeleroBackup, VeleroSchedule } from '@/lib/k8s/velero/ops'
import { scheduleLabel } from './etcdUi'
import { trimEndChar } from '@/lib/trimChars'

const SCHEDULES = ['0 */6 * * *', '0 */12 * * *', '0 0 * * *'] as const
const CUSTOM = '__custom'
const DEFAULT_RETENTION_DAYS = 30
const validDays = (n: number) => Number.isInteger(n) && n >= 1 && n <= 365
/** The default name a namespace is restored under: "<ns>-restore", within the 63 characters of a name. */
export const restoreTarget = (ns: string) => `${trimEndChar(ns.slice(0, 55), '-')}-restore`
const KNOWN = new Set(['velero_foreign', 'velero_absent', 'velero_busy', 'secret_conflict', 'target_not_found', 'cluster_unreachable', 'invalid_request', 'backup_not_found', 'schedule_not_found', 'conflict', 'already_exists', 'forbidden', 'backup_busy', 'backup_not_restorable', 'schedule_exists'])
export const veleroErrorKey = (code: unknown) => (typeof code === 'string' && KNOWN.has(code) ? code : 'generic')

/** One call of the Velero routes; the error, as a message key, when it fails. */
export async function veleroCall(url: string, method: string, body?: unknown): Promise<{ ok: boolean; body: any; error: string | null }> {
  const res = await fetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }).catch(() => null)
  const json = await res?.json().catch(() => null)
  return { ok: !!res?.ok, body: json, error: res?.ok ? null : veleroErrorKey(json?.error) }
}

function Frame({ icon, title, testId, busy, onClose, actions, children }: { icon: string; title: string; testId: string; busy: boolean; onClose: () => void; actions: React.ReactNode; children: React.ReactNode }) {
  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className={icon} style={{ fontSize: 20 }} />
        <Box sx={{ flex: 1 }}>{title}</Box>
      </DialogTitle>
      <DialogContent dividers sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 1.5 }} data-testid={testId}>{children}</DialogContent>
      <DialogActions>{actions}</DialogActions>
    </Dialog>
  )
}

function Namespaces({ options, value, onChange, disabled, label }: { options: string[]; value: string[]; onChange: (v: string[]) => void; disabled: boolean; label: string }) {
  return (
    <Autocomplete
      multiple size='small' options={options} value={value} disabled={disabled} disableCloseOnSelect
      onChange={(_, v) => onChange(v)}
      renderInput={params => <TextField {...params} label={label} slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps.htmlInput, 'aria-label': label } }} />}
    />
  )
}

const RETENTION_MARKS = [7, 30, 90, 180, 365].map(value => ({ value }))

/** How long a backup is kept, from a day to a year. */
function Retention({ value, onChange, disabled }: { value: number; onChange: (v: number) => void; disabled: boolean }) {
  const t = useTranslations('kubernetes.velero')
  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('col.retention')}</Typography>
        <Typography variant='body2' sx={{ fontWeight: 600 }} data-testid='velero-retention-value'>{t('days', { n: value })}</Typography>
      </Box>
      <Box sx={{ px: 1 }}>
        <Slider
          size='small' value={value} min={1} max={365} step={1} marks={RETENTION_MARKS} disabled={disabled}
          onChange={(_, v) => onChange(v as number)} valueLabelDisplay='auto' valueLabelFormat={v => t('days', { n: v })}
          slotProps={{ input: { 'aria-label': t('field.retention') } }}
        />
      </Box>
    </Box>
  )
}

/** Installs Velero on a storage of the organization, or moves it to another one. */
export function VeleroInstallDialog({ base, current, onClose, onStarted }: { base: string; current: BackupTargetView | null; onClose: () => void; onStarted: () => void }) {
  const t = useTranslations('kubernetes.velero')
  const [targets, setTargets] = useState<BackupTargetView[] | null>(null)
  const [targetId, setTargetId] = useState(current?.id ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void fetch('/api/v1/k8s/backup-targets', { cache: 'no-store' })
      .then(async r => (r.ok ? ((await r.json())?.targets ?? []) : []))
      .catch(() => [])
      .then((list: BackupTargetView[]) => { setTargets(list); if (!current && list.length === 1) setTargetId(list[0].id) })
  }, [current])

  const install = async () => {
    setBusy(true)
    setError(null)
    const r = await veleroCall(base, 'PUT', { targetId })
    setBusy(false)
    if (r.ok) onStarted()
    else setError(t(`error.${r.error}`))
  }

  const moving = !!current && targetId !== current.id
  return (
    <Frame
      icon='ri-apps-2-line' title={current ? t('storageTitle') : t('installTitle')} testId='velero-install' busy={busy} onClose={onClose}
      actions={<>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant='contained' disabled={busy || !targetId || (!!current && !moving)} startIcon={busy ? <K8sSpinner size={14} /> : undefined} onClick={() => { void install() }}>
          {current ? t('apply') : t('install')}
        </Button>
      </>}
    >
      {!current && <Typography variant='body2'>{t('installWhat')}</Typography>}
      {targets === null && <K8sSpinner size={18} />}
      {targets !== null && targets.length === 0 && <Alert severity='info'>{t('noStorage')}</Alert>}
      {targets !== null && targets.length > 0 && (
        <FormControl size='small' fullWidth>
          <InputLabel id='velero-storage-label'>{t('field.storage')}</InputLabel>
          <Select labelId='velero-storage-label' label={t('field.storage')} value={targetId} onChange={e => setTargetId(e.target.value)} sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('field.storage') }} disabled={busy}>
            {targets.map(x => <MenuItem key={x.id} value={x.id}>{x.name}</MenuItem>)}
          </Select>
        </FormControl>
      )}
      {moving && <Alert severity='warning'>{t('moveWarning')}</Alert>}
      {error && <Alert severity='error'>{error}</Alert>}
    </Frame>
  )
}

/** A backup now of the namespaces chosen. */
export function VeleroBackupDialog({ base, namespaces, onClose, onDone }: { base: string; namespaces: string[]; onClose: () => void; onDone: (name: string) => void }) {
  const t = useTranslations('kubernetes.velero')
  const [chosen, setChosen] = useState<string[]>([])
  const [days, setDays] = useState(DEFAULT_RETENTION_DAYS)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const go = async () => {
    setBusy(true)
    setError(null)
    const r = await veleroCall(`${base}/backups`, 'POST', { namespaces: chosen, retentionDays: days })
    setBusy(false)
    if (r.ok) onDone(r.body?.name ?? '')
    else setError(t(`error.${r.error}`))
  }
  return (
    <Frame
      icon='ri-save-3-line' title={t('backupTitle')} testId='velero-backup' busy={busy} onClose={onClose}
      actions={<>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant='contained' disabled={busy || chosen.length === 0 || !validDays(days)} startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-save-3-line' />} onClick={() => { void go() }}>{t('backupNow')}</Button>
      </>}
    >
      <Typography variant='body2'>{t('backupWhat')}</Typography>
      <Namespaces options={namespaces} value={chosen} onChange={setChosen} disabled={busy} label={t('field.namespaces')} />
      <Retention value={days} onChange={setDays} disabled={busy} />
      {error && <Alert severity='error'>{error}</Alert>}
    </Frame>
  )
}

/** Creates or changes a schedule. */
export function VeleroScheduleDialog({ base, namespaces, schedule, onClose, onDone }: { base: string; namespaces: string[]; schedule: VeleroSchedule | null; onClose: () => void; onDone: () => void }) {
  const t = useTranslations('kubernetes.velero')
  const tEtcd = useTranslations('kubernetes.etcd')
  const known = schedule ? (SCHEDULES as readonly string[]).includes(schedule.cron) : true
  const [name, setName] = useState(schedule?.name ?? '')
  const [choice, setChoice] = useState<string>(schedule ? (known ? schedule.cron : CUSTOM) : '0 0 * * *')
  const [cron, setCron] = useState(schedule && !known ? schedule.cron : '')
  const [chosen, setChosen] = useState<string[]>(schedule?.namespaces ?? [])
  const [days, setDays] = useState(schedule?.ttlHours ? Math.max(1, Math.round(schedule.ttlHours / 24)) : DEFAULT_RETENTION_DAYS)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const go = async () => {
    setBusy(true)
    setError(null)
    const r = await veleroCall(`${base}/schedules`, 'PUT', { name, cron: choice === CUSTOM ? cron : choice, namespaces: chosen, retentionDays: days, paused: schedule?.paused ?? false, ...(schedule ? {} : { create: true }) })
    setBusy(false)
    if (r.ok) onDone()
    else setError(t(`error.${r.error}`))
  }
  return (
    <Frame
      icon='ri-calendar-schedule-line' title={schedule ? t('scheduleEditTitle', { name: schedule.name }) : t('scheduleTitle')} testId='velero-schedule' busy={busy} onClose={onClose}
      actions={<>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant='contained' disabled={busy || !name.trim() || chosen.length === 0 || !validDays(days) || (choice === CUSTOM && !cron.trim())} startIcon={busy ? <K8sSpinner size={14} /> : undefined} onClick={() => { void go() }}>{t('save')}</Button>
      </>}
    >
      <TextField size='small' label={t('field.name')} value={name} onChange={e => setName(e.target.value)} disabled={busy || !!schedule} slotProps={{ htmlInput: { 'aria-label': t('field.name') } }} />
      <Box sx={{ display: 'flex', gap: 1 }}>
        <FormControl size='small' sx={{ flex: 1, minWidth: 0 }}>
          <InputLabel id='velero-frequency-label'>{t('field.frequency')}</InputLabel>
          <Select labelId='velero-frequency-label' label={t('field.frequency')} value={choice} onChange={e => setChoice(e.target.value)} sx={SMALL_SELECT_SX} inputProps={{ 'aria-label': t('field.frequency') }} disabled={busy}>
            {SCHEDULES.map(c => <MenuItem key={c} value={c}>{scheduleLabel(tEtcd, c)}</MenuItem>)}
            <MenuItem value={CUSTOM}>{t('customCron')}</MenuItem>
          </Select>
        </FormControl>
        {choice === CUSTOM && <TextField size='small' sx={{ flex: 1 }} label={t('field.cron')} value={cron} onChange={e => setCron(e.target.value)} disabled={busy} placeholder='0 2 * * *' slotProps={{ htmlInput: { 'aria-label': t('field.cron') } }} />}
      </Box>
      <Namespaces options={namespaces} value={chosen} onChange={setChosen} disabled={busy} label={t('field.namespaces')} />
      <Retention value={days} onChange={setDays} disabled={busy} />
      {error && <Alert severity='error'>{error}</Alert>}
    </Frame>
  )
}

/** Restores namespaces of a backup, by default under new names, once the backup's name is typed again. */
export function VeleroRestoreDialog({ base, backup, existing, onClose, onDone }: { base: string; backup: VeleroBackup; existing: string[]; onClose: () => void; onDone: () => void }) {
  const t = useTranslations('kubernetes.velero')
  const [chosen, setChosen] = useState<string[]>(backup.namespaces)
  const [targets, setTargets] = useState<Record<string, string>>(Object.fromEntries(backup.namespaces.map(n => [n, restoreTarget(n)])))
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const go = async () => {
    setBusy(true)
    setError(null)
    const mapping = Object.fromEntries(chosen.map(n => [n, (targets[n] ?? n).trim() || n]))
    const r = await veleroCall(`${base}/restores`, 'POST', { backup: backup.name, namespaces: chosen, mapping, confirm })
    setBusy(false)
    if (r.ok) onDone()
    else setError(t(`error.${r.error}`))
  }
  return (
    <Frame
      icon='ri-history-line' title={t('restoreTitle', { name: backup.name })} testId='velero-restore' busy={busy} onClose={onClose}
      actions={<>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant='contained' color='warning' disabled={busy || chosen.length === 0 || confirm !== backup.name} startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-history-line' />} onClick={() => { void go() }}>{t('restore')}</Button>
      </>}
    >
      <Typography variant='body2'>{t('restoreWhat')}</Typography>
      {backup.namespaces.map(n => {
        const as = (targets[n] ?? n).trim() || n
        return (
          <Box key={n} sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
              <FormControlLabel
                control={<Checkbox size='small' checked={chosen.includes(n)} disabled={busy} onChange={e => setChosen(c => (e.target.checked ? [...c, n] : c.filter(x => x !== n)))} />}
                label={<Typography variant='body2' sx={{ fontWeight: 600 }}>{n}</Typography>}
              />
              <TextField
                size='small' label={t('field.restoreAs')} value={targets[n] ?? ''} disabled={busy || !chosen.includes(n)} sx={{ minWidth: 240 }}
                onChange={e => setTargets(x => ({ ...x, [n]: e.target.value }))} slotProps={{ htmlInput: { 'aria-label': t('restoreAsLabel', { namespace: n }) } }}
              />
            </Box>
            {chosen.includes(n) && existing.includes(as) && <Alert severity='warning' sx={{ py: 0 }}>{t('restoreExisting', { namespace: as })}</Alert>}
          </Box>
        )
      })}
      <TextField size='small' label={t('confirmLabel', { name: backup.name })} value={confirm} onChange={e => setConfirm(e.target.value)} disabled={busy} slotProps={{ htmlInput: { 'aria-label': t('confirmLabel', { name: backup.name }) } }} />
      {error && <Alert severity='error'>{error}</Alert>}
    </Frame>
  )
}
