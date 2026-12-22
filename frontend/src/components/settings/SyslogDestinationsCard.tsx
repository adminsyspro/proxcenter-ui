'use client'

// Syslog / SIEM destinations of the audit log (issue #184), the body of the
// Syslog / SIEM settings tab. Storage and routes are this app's own: the audit
// log is written by Next, not by the orchestrator.

import { useState } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'

import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Checkbox,
  Chip,
  Collapse,
  Dialog,
  DialogContent,
  FormControl,
  FormControlLabel,
  FormHelperText,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'

import AppDialogTitle from '@/components/ui/AppDialogTitle'
import NumericTextField from '@/components/ui/NumericTextField'
import { DestinationDialogActions, SMALL_SELECT_SX, TestResultAlert } from '@/components/settings/destinations/DestinationDialogParts'
import {
  ActivityCaption,
  DeleteDestinationDialog,
  DestinationListState,
  DestinationRowActions,
  HealthDot,
  type DestinationHealth,
  type DestinationMessage,
} from '@/components/settings/destinations/DestinationListParts'
import { fetchJson } from '@/components/settings/destinations/fetchJson'
import {
  AUDIT_CATEGORIES,
  MAX_SYSLOG_DESTINATIONS,
  SYSLOG_FACILITIES,
  SYSLOG_FORMATS,
  SYSLOG_FRAMINGS,
  SYSLOG_HOSTNAME_MAX,
  SYSLOG_TRANSPORTS,
  defaultSyslogPort,
  isValidSyslogHostname,
  type SyslogDestination,
  type SyslogDestinationStatus,
  type SyslogFormat,
  type SyslogFraming,
  type SyslogTransport,
} from '@/lib/syslog/types'

const API = '/api/v1/settings/syslog'

type Payload = {
  destinations: SyslogDestination[]
  status: Record<string, SyslogDestinationStatus>
  limits?: { maxDestinations: number }
  /** What a destination with an empty hostname sends. */
  defaultHostname?: string
}

type TestResult = { ok: boolean; error?: string; message?: string }

const fetcher = (url: string) => fetchJson<Payload>(url)

function newDestination(): SyslogDestination {
  return {
    id: '',
    name: '',
    enabled: true,
    host: '',
    port: defaultSyslogPort('udp'),
    transport: 'udp',
    format: 'rfc5424',
    framing: 'newline',
    facility: 13,
    hostname: '',
    categories: [],
    tls: { verify: true, ca: '', serverName: '' },
  }
}

function healthOf(dest: SyslogDestination, st?: SyslogDestinationStatus): DestinationHealth {
  if (!dest.enabled) return 'disabled'
  if (!st) return 'idle'
  if (st.lastErrorAt && (!st.lastSentAt || st.lastErrorAt > st.lastSentAt)) return 'error'
  if (st.sent > 0) return 'ok'
  return 'idle'
}

function isStream(transport: SyslogTransport) {
  return transport !== 'udp'
}

export default function SyslogDestinationsCard() {
  const t = useTranslations('settings.syslog')
  const tc = useTranslations('common')
  const { data, error: loadError, isLoading, mutate } = useSWR<Payload>(API, fetcher, { refreshInterval: 15_000 })

  const [message, setMessage] = useState<DestinationMessage | null>(null)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState<SyslogDestination | null>(null)
  const [deleting, setDeleting] = useState<SyslogDestination | null>(null)

  const destinations = data?.destinations ?? []
  const status = data?.status ?? {}
  const max = data?.limits?.maxDestinations ?? MAX_SYSLOG_DESTINATIONS

  const categoryLabel = (c: string) => t(`categories.${c}` as any)
  const formatLabel = (f: SyslogFormat) => t(`formats.${f}`)

  const save = async (next: SyslogDestination[]): Promise<boolean> => {
    setSaving(true)
    setMessage(null)
    try {
      const res = await fetchJson<Payload>(API, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destinations: next }),
      })
      await mutate(res, { revalidate: false })
      setMessage({ type: 'success', text: t('saved') })
      return true
    } catch (err: any) {
      setMessage({ type: 'error', text: `${t('saveError')} ${err.message}` })
      return false
    } finally {
      setSaving(false)
    }
  }

  const upsert = async (dest: SyslogDestination) => {
    const exists = dest.id && destinations.some(d => d.id === dest.id)
    const next = exists ? destinations.map(d => (d.id === dest.id ? dest : d)) : [...destinations, dest]
    if (await save(next)) setEditing(null)
  }

  const toggle = (dest: SyslogDestination, enabled: boolean) =>
    save(destinations.map(d => (d.id === dest.id ? { ...d, enabled } : d)))

  const remove = async (dest: SyslogDestination) => {
    if (await save(destinations.filter(d => d.id !== dest.id))) setDeleting(null)
  }

  const activityText = (dest: SyslogDestination, st?: SyslogDestinationStatus) => {
    if (!dest.enabled) return tc('disabled')
    if (!st || (st.sent === 0 && !st.lastError)) return t('neverSent')
    const parts: string[] = []
    if (healthOf(dest, st) === 'error' && st.lastError) {
      parts.push(t('lastError', { error: st.lastError.length > 80 ? `${st.lastError.slice(0, 79)}…` : st.lastError }))
    } else if (st.lastSentAt) {
      parts.push(t('lastSent', { time: new Date(st.lastSentAt).toLocaleString() }))
    }
    parts.push(t('sentCount', { count: st.sent }))
    if (st.dropped > 0) parts.push(t('droppedCount', { count: st.dropped }))
    return parts.join(' · ')
  }

  return (
    <Card variant='outlined'>
      <CardContent>
        <Stack direction='row' spacing={2} sx={{ alignItems: 'flex-start', mb: 2 }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>
              {t('destinations')}
            </Typography>
          </Box>
          <Tooltip title={destinations.length >= max ? t('limitReached', { max }) : ''}>
            <span>
              <Button
                variant='contained'
                size='small'
                startIcon={<i className='ri-add-line' />}
                disabled={isLoading || Boolean(loadError) || destinations.length >= max}
                onClick={() => setEditing(newDestination())}
              >
                {t('add')}
              </Button>
            </span>
          </Tooltip>
        </Stack>

        <DestinationListState
          loadError={loadError}
          loadErrorLabel={t('loadError')}
          message={message}
          onCloseMessage={() => setMessage(null)}
          isLoading={isLoading}
          empty={destinations.length === 0}
          emptyLabel={t('empty')}
        />

        {!isLoading && destinations.length > 0 && (
          <Table size='small'>
            <TableHead>
              <TableRow>
                <TableCell padding='checkbox' />
                <TableCell>{t('columns.name')}</TableCell>
                <TableCell>{t('columns.target')}</TableCell>
                <TableCell>{t('columns.format')}</TableCell>
                <TableCell>{t('columns.categories')}</TableCell>
                <TableCell>{t('columns.activity')}</TableCell>
                <TableCell align='right'>{tc('actions')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {destinations.map(dest => {
                const st = status[dest.id]
                const health = healthOf(dest, st)
                return (
                  <TableRow key={dest.id} hover>
                    <TableCell padding='checkbox'>
                      <HealthDot health={health} title={activityText(dest, st)} />
                    </TableCell>
                    <TableCell sx={{ maxWidth: 200 }}>
                      <Typography variant='body2' sx={{ fontWeight: 500 }} noWrap>
                        {dest.name}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <Stack direction='row' spacing={1} sx={{ alignItems: 'center' }}>
                        <Typography variant='body2' noWrap>
                          {dest.host}:{dest.port}
                        </Typography>
                        <Chip size='small' variant='outlined' label={dest.transport.toUpperCase()} />
                      </Stack>
                    </TableCell>
                    <TableCell>
                      <Chip size='small' label={formatLabel(dest.format)} />
                    </TableCell>
                    <TableCell>
                      <Typography variant='body2' noWrap>
                        {dest.categories.length === 0
                          ? t('allCategories')
                          : t('categoriesCount', { count: dest.categories.length })}
                      </Typography>
                    </TableCell>
                    <TableCell sx={{ maxWidth: 260 }}>
                      <ActivityCaption health={health} text={activityText(dest, st)} />
                    </TableCell>
                    <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
                      <DestinationRowActions
                        enabled={dest.enabled}
                        saving={saving}
                        onToggle={enabled => toggle(dest, enabled)}
                        onEdit={() => setEditing(dest)}
                        onDelete={() => setDeleting(dest)}
                      />
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>

      {editing && (
        <DestinationDialog
          initial={editing}
          saving={saving}
          onCancel={() => setEditing(null)}
          onSave={upsert}
          categoryLabel={categoryLabel}
          defaultHostname={data?.defaultHostname ?? ''}
        />
      )}

      <DeleteDestinationDialog
        open={Boolean(deleting)}
        title={t('deleteConfirm.title')}
        body={deleting && t('deleteConfirm.body', { name: deleting.name })}
        saving={saving}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove(deleting)}
      />
    </Card>
  )
}

type DialogProps = {
  initial: SyslogDestination
  saving: boolean
  onCancel: () => void
  onSave: (dest: SyslogDestination) => Promise<void>
  categoryLabel: (c: string) => string
  defaultHostname: string
}

function DestinationDialog({ initial, saving, onCancel, onSave, categoryLabel, defaultHostname }: DialogProps) {
  const t = useTranslations('settings.syslog')
  const [form, setForm] = useState<SyslogDestination>(initial)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  const [touched, setTouched] = useState(false)

  // The stored filter keeps its meaning (empty = every category); the dialog
  // shows it as boxes, all ticked for "every category".
  const [picked, setPicked] = useState<SyslogDestination['categories']>(
    initial.categories.length ? initial.categories : [...AUDIT_CATEGORIES],
  )

  const isNew = !initial.id
  const nameMissing = form.name.trim() === ''
  const hostMissing = form.host.trim() === ''
  const noCategory = picked.length === 0
  const hostnameInvalid = !isValidSyslogHostname(form.hostname.trim())
  let hostnameHelper = t('fields.hostnameHelperNoDefault')
  if (hostnameInvalid) hostnameHelper = t('fields.hostnameInvalid')
  else if (defaultHostname) hostnameHelper = t('fields.hostnameHelper', { name: defaultHostname })
  const invalid = nameMissing || hostMissing || noCategory || hostnameInvalid
  const allPicked = picked.length === AUDIT_CATEGORIES.length

  const togglePicked = (c: SyslogDestination['categories'][number]) =>
    setPicked(p => (p.includes(c) ? p.filter(x => x !== c) : AUDIT_CATEGORIES.filter(x => x === c || p.includes(x))))

  const toSave = (): SyslogDestination => ({ ...form, hostname: form.hostname.trim(), categories: allPicked ? [] : picked })

  const patch = (partial: Partial<SyslogDestination>) => setForm(f => ({ ...f, ...partial }))

  const setTransport = (transport: SyslogTransport) =>
    setForm(f => ({
      ...f,
      transport,
      port: f.port === defaultSyslogPort(f.transport) ? defaultSyslogPort(transport) : f.port,
    }))

  const runTest = async () => {
    setTouched(true)
    if (invalid) return
    setTesting(true)
    setTestResult(null)
    try {
      const r = await fetchJson<TestResult>(`${API}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(toSave()),
      })
      setTestResult(r)
    } catch (err: any) {
      setTestResult({ ok: false, error: err.message })
    } finally {
      setTesting(false)
    }
  }

  const submit = async () => {
    setTouched(true)
    if (invalid) return
    await onSave({ ...toSave(), name: form.name.trim(), host: form.host.trim() })
  }

  const testText = (r: TestResult) => {
    if (!r.ok) return t('testFailed', { error: r.error ?? '' })
    return form.transport === 'udp'
      ? t('testOkUdp', { host: form.host, port: form.port })
      : t('testOk', { host: form.host, port: form.port })
  }

  return (
    <Dialog open onClose={onCancel} maxWidth='sm' fullWidth>
      <AppDialogTitle onClose={onCancel} icon={<i className='ri-broadcast-line' />}>
        {isNew ? t('dialog.addTitle') : t('dialog.editTitle')}
      </AppDialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={2}>
          <TextField
            size='small'
            fullWidth
            required
            label={t('fields.name')}
            value={form.name}
            onChange={e => patch({ name: e.target.value })}
            error={touched && nameMissing}
            autoFocus={isNew}
          />

          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '2fr 1fr' }, gap: 2 }}>
            <TextField
              size='small'
              fullWidth
              required
              label={t('fields.host')}
              value={form.host}
              onChange={e => patch({ host: e.target.value })}
              error={touched && hostMissing}
              placeholder='siem.example.com'
            />
            <NumericTextField
              size='small'
              fullWidth
              type='number'
              label={t('fields.port')}
              value={form.port}
              onChange={port => patch({ port })}
              fallback={defaultSyslogPort(form.transport)}
              min={1}
              max={65535}
            />
          </Box>

          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 2 }}>
            <FormControl size='small' fullWidth sx={SMALL_SELECT_SX}>
              <InputLabel>{t('fields.transport')}</InputLabel>
              <Select
                value={form.transport}
                label={t('fields.transport')}
                onChange={e => setTransport(e.target.value as SyslogTransport)}
              >
                {SYSLOG_TRANSPORTS.map(tr => (
                  <MenuItem key={tr} value={tr}>
                    {tr.toUpperCase()}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>

            <FormControl size='small' fullWidth sx={SMALL_SELECT_SX}>
              <InputLabel>{t('fields.format')}</InputLabel>
              <Select
                value={form.format}
                label={t('fields.format')}
                onChange={e => patch({ format: e.target.value as SyslogFormat })}
              >
                {SYSLOG_FORMATS.map(f => (
                  <MenuItem key={f} value={f}>
                    {t(`formats.${f}`)}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Box>
          <FormHelperText sx={{ mt: -1.5, mx: 1.75 }}>{t(`transportHelper.${form.transport}`)}</FormHelperText>

          <FormControl size='small' fullWidth sx={SMALL_SELECT_SX}>
            <InputLabel>{t('fields.facility')}</InputLabel>
            <Select
              value={form.facility}
              label={t('fields.facility')}
              onChange={e => patch({ facility: Number(e.target.value) })}
            >
              {SYSLOG_FACILITIES.map(f => (
                <MenuItem key={f.code} value={f.code}>
                  {f.label} ({f.code})
                </MenuItem>
              ))}
            </Select>
          </FormControl>

          <TextField
            size='small'
            fullWidth
            label={t('fields.hostname')}
            value={form.hostname}
            onChange={e => patch({ hostname: e.target.value })}
            placeholder={defaultHostname}
            error={hostnameInvalid}
            helperText={hostnameHelper}
            // Label kept up so the automatic name shows in the empty field.
            slotProps={{ htmlInput: { maxLength: SYSLOG_HOSTNAME_MAX }, inputLabel: { shrink: true } }}
          />

          {isStream(form.transport) && (
            <FormControl size='small' fullWidth sx={SMALL_SELECT_SX}>
              <InputLabel>{t('fields.framing')}</InputLabel>
              <Select
                value={form.framing}
                label={t('fields.framing')}
                onChange={e => patch({ framing: e.target.value as SyslogFraming })}
              >
                {SYSLOG_FRAMINGS.map(fr => (
                  <MenuItem key={fr} value={fr}>
                    {t(`framings.${fr === 'octet-counting' ? 'octetCounting' : fr}`)}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          )}

          <Box
            component='fieldset'
            sx={{ m: 0, px: 1.5, pt: 0.5, pb: 1, border: 1, borderColor: touched && noCategory ? 'error.main' : 'divider', borderRadius: 1 }}
          >
            <Typography component='legend' variant='caption' sx={{ color: 'text.secondary', px: 0.5 }}>
              {t('fields.categories')}
            </Typography>
            <FormControlLabel
              control={
                <Checkbox
                  size='small'
                  checked={allPicked}
                  indeterminate={!allPicked && !noCategory}
                  onChange={() => setPicked(allPicked ? [] : [...AUDIT_CATEGORIES])}
                />
              }
              label={<Typography variant='body2' sx={{ fontWeight: 600 }}>{t('allCategories')}</Typography>}
            />
            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'repeat(2, 1fr)', sm: 'repeat(3, 1fr)' }, columnGap: 1 }}>
              {AUDIT_CATEGORIES.map(c => (
                <FormControlLabel
                  key={c}
                  sx={{ mr: 0 }}
                  control={<Checkbox size='small' checked={picked.includes(c)} onChange={() => togglePicked(c)} />}
                  label={<Typography variant='body2'>{categoryLabel(c)}</Typography>}
                />
              ))}
            </Box>
            <FormHelperText error={touched && noCategory}>
              {touched && noCategory ? t('fields.categoriesNone') : t('fields.categoriesHelper')}
            </FormHelperText>
          </Box>

          <Collapse in={form.transport === 'tls'} unmountOnExit>
            <Stack spacing={2} sx={{ p: 2, border: 1, borderColor: 'divider', borderRadius: 1 }}>
              <Typography variant='subtitle2'>{t('tls.title')}</Typography>
              <Box>
                <FormControlLabel
                  control={
                    <Switch
                      checked={form.tls.verify}
                      onChange={e => patch({ tls: { ...form.tls, verify: e.target.checked } })}
                    />
                  }
                  label={t('tls.verify')}
                />
                {!form.tls.verify && (
                  <Alert severity='warning' sx={{ mt: 1 }}>
                    {t('tls.verifyWarning')}
                  </Alert>
                )}
              </Box>
              <TextField
                size='small'
                fullWidth
                label={t('tls.serverName')}
                value={form.tls.serverName}
                onChange={e => patch({ tls: { ...form.tls, serverName: e.target.value } })}
                helperText={t('tls.serverNameHelper')}
              />
              <TextField
                size='small'
                fullWidth
                multiline
                minRows={3}
                maxRows={8}
                label={t('tls.ca')}
                value={form.tls.ca}
                onChange={e => patch({ tls: { ...form.tls, ca: e.target.value } })}
                helperText={t('tls.caHelper')}
                placeholder='-----BEGIN CERTIFICATE-----'
                slotProps={{ input: { sx: { fontFamily: 'monospace', fontSize: '0.75rem' } } }}
              />
            </Stack>
          </Collapse>

          <FormControlLabel
            control={<Switch checked={form.enabled} onChange={e => patch({ enabled: e.target.checked })} />}
            label={t('fields.enabled')}
          />

          {testResult && (
            <TestResultAlert
              ok={testResult.ok}
              text={testText(testResult)}
              details={testResult.message}
              onClose={() => setTestResult(null)}
            />
          )}
        </Stack>
      </DialogContent>
      <DestinationDialogActions
        testing={testing}
        saving={saving}
        testLabel={t('test')}
        testingLabel={t('testing')}
        onTest={runTest}
        onCancel={onCancel}
        onSave={submit}
      />
    </Dialog>
  )
}
