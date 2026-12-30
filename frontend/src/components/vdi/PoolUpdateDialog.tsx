'use client'

import { useEffect, useRef, useState } from 'react'

import { useLocale, useTranslations } from 'next-intl'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControl, FormControlLabel, FormLabel, MenuItem, Radio, RadioGroup, Stack, TextField, Typography } from '@mui/material'

import { RefusalText } from './PortalFields'
import { isBehind, versionsFor } from './templateParts'
import { machineOf, SMALL_SELECT_SX, type VdiTemplatePool, type VdiTemplateRow, type VdiTemplateVersion } from './types'

export interface PoolUpdateBody { buildId: string; startAt: string | null; sessions?: 'wait' | 'close'; keepOpen?: number; locale: string }

interface Props {
  open: boolean
  template: VdiTemplateRow | null
  pool: VdiTemplatePool | null
  onClose: () => void
  /** Resolves to an error code of the API, or null once it is planned. */
  onSubmit: (pool: VdiTemplatePool, body: PoolUpdateBody) => Promise<string | null>
}

const two = (n: number) => `${n}`.padStart(2, '0')
/** As the field of a date has it, in the time of the browser. */
const localValue = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`
/** The next evening. */
function tonight(now = new Date()) {
  const d = new Date(now)
  d.setHours(22, 0, 0, 0)
  if (d <= now) d.setDate(d.getDate() + 1)
  return localValue(d)
}

/** Give a pool another version of its template, now or later. */
export default function PoolUpdateDialog({ open, template, pool, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  const locale = useLocale()
  /** As they were when the form opened: the list is read again under it. */
  const [first, setFirst] = useState<{ pool: VdiTemplatePool; versions: VdiTemplateVersion[]; behind: boolean } | null>(null)
  const [form, setForm] = useState({ buildId: '', later: false, date: '', close: false, keepOpen: '' })
  const [refusal, setRefusal] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  /** An answer for a dialog closed meanwhile is dropped. */
  const turn = useRef(0)

  useEffect(() => {
    if (!open || !template || !pool) return
    const versions = versionsFor(template, pool)
    setFirst({ pool, versions, behind: isBehind(template, pool) })
    // One server at a time, unless told otherwise.
    setForm({ buildId: versions[0]?.id ?? '', later: false, date: tonight(), close: false, keepOpen: `${Math.max(0, pool.maxSize - 1)}` })
    setRefusal(null)
    setSaving(false)

    return () => { turn.current++ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pool?.id])

  const change = (patch: Partial<typeof form>) => {
    setRefusal(null)
    setForm(f => ({ ...f, ...patch }))
  }

  const about = first?.pool
  const apps = about?.type === 'apps'
  const most = (about?.maxSize ?? 1) - 1
  const keepOpen = form.keepOpen.trim() === '' ? NaN : Number(form.keepOpen)
  const wrongKeep = apps && most > 0 && !(Number.isInteger(keepOpen) && keepOpen >= 0 && keepOpen <= most)
  const at = form.later ? new Date(form.date) : null
  const wrongDate = at !== null && !(at.getTime() > Date.now())
  // Those that have that version already stay.
  const target = first?.versions.find(v => v.id === form.buildId)
  const replaced = about?.free.filter(vmid => vmid !== target?.vmid).length ?? 0
  const versionText = (v: VdiTemplateVersion) => [t('templates.version', { version: v.version }), v.finishedAt && new Date(v.finishedAt).toLocaleDateString(locale), v.note].filter(Boolean).join(' · ')

  const submit = async () => {
    if (!about) return
    const mine = turn.current
    setSaving(true)
    const code = await onSubmit(about, {
      buildId: form.buildId, startAt: at?.toISOString() ?? null, locale,
      ...(apps && { sessions: form.close ? 'close' : 'wait', keepOpen: most > 0 ? keepOpen : 0 }),
    })
    if (mine !== turn.current) return
    setSaving(false)
    if (code) setRefusal(code)
    else onClose()
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t(first?.behind === false ? 'templates.updates.changeOf' : 'templates.updates.actionOf', { name: about?.name ?? '' })}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={5}>
          {refusal && <Alert severity='error'><RefusalText code={refusal} about={machineOf(about)} /></Alert>}
          <TextField select size='small' fullWidth sx={SMALL_SELECT_SX} label={t('templates.versionLabel')} value={form.buildId} onChange={e => change({ buildId: e.target.value })}>
            {first?.versions.map(v => <MenuItem key={v.id} value={v.id}>{versionText(v)}</MenuItem>)}
          </TextField>

          <FormControl>
            <FormLabel id='vdi-update-when'>{t('templates.updates.when')}</FormLabel>
            <RadioGroup row aria-labelledby='vdi-update-when' value={form.later ? 'later' : 'now'} onChange={(_e, v) => change({ later: v === 'later' })} sx={{ alignItems: 'center' }}>
              <FormControlLabel value='now' control={<Radio size='small' />} label={t('templates.updates.now')} />
              <FormControlLabel value='later' control={<Radio size='small' />} label={t('templates.updates.at')} />
              {form.later && (
                <TextField
                  type='datetime-local' size='small' value={form.date} error={wrongDate} onChange={e => change({ date: e.target.value })}
                  slotProps={{ htmlInput: { 'aria-label': t('templates.updates.date'), min: localValue(new Date()) } }}
                />
              )}
            </RadioGroup>
          </FormControl>

          {apps ? (
            <>
              <FormControl>
                <FormLabel id='vdi-update-sessions'>{t('templates.updates.sessions', { count: about.sessions })}</FormLabel>
                <RadioGroup aria-labelledby='vdi-update-sessions' value={form.close ? 'close' : 'wait'} onChange={(_e, v) => change({ close: v === 'close' })}>
                  <FormControlLabel value='wait' control={<Radio size='small' />} label={t('templates.updates.wait')} />
                  <FormControlLabel value='close' control={<Radio size='small' />} label={t('templates.updates.close')} />
                </RadioGroup>
              </FormControl>
              {most > 0 ? (
                <TextField
                  size='small' label={t('templates.updates.keepOpen')} value={form.keepOpen} error={wrongKeep} helperText={t('templates.updates.keepOpenHelp', { max: most })}
                  onChange={e => change({ keepOpen: e.target.value })} slotProps={{ htmlInput: { inputMode: 'numeric' } }}
                />
              ) : <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('templates.updates.oneServer')}</Typography>}
            </>
          ) : (
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>
              {about && [about.held > 0 && t('templates.updates.held', { count: about.held }), replaced > 0 && t('templates.updates.free', { count: replaced }), t('templates.updates.next')].filter(Boolean).join(' ')}
            </Typography>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' disabled={!form.buildId || wrongDate || wrongKeep || saving} onClick={submit}>{t(first?.behind === false ? 'templates.updates.change' : 'templates.updates.action')}</Button>
      </DialogActions>
    </Dialog>
  )
}
