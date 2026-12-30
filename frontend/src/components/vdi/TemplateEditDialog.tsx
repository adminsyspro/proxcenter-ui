'use client'

import { useEffect, useRef, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material'

import { ErrorText } from './PortalFields'
import { VM_NAME, type TemplateBuildRefusal } from './TemplateBuildDialog'
import type { VdiTemplateRow } from './types'

/** What changed, and nothing else. */
export interface TemplatePatch { name?: string; note?: string; cores?: number; memoryMb?: number }

interface Props {
  open: boolean
  template: VdiTemplateRow | null
  onClose: () => void
  /** Resolves to why the API refused, or null once it is saved. */
  onSubmit: (template: VdiTemplateRow, patch: TemplatePatch) => Promise<TemplateBuildRefusal | null>
}

/** As it is typed: with a comma too. */
export const numberOf = (text: string) => (text.trim() === '' ? NaN : Number(text.replace(',', '.')))
export const inGb = (bytes: number | null) => (bytes === null ? '' : `${Math.round(bytes / 1024 ** 3 * 100) / 100}`)

/** Limits of the API. */
export const isCores = (cores: number) => Number.isInteger(cores) && cores >= 1 && cores <= 128
export const isMemory = (memoryMb: number) => memoryMb >= 512 && memoryMb <= 1_048_576

/** The name and the note of a template, and the processor and memory of its next desktops. */
export default function TemplateEditDialog({ open, template, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  /** The template when the form opened: the list is read again under it. */
  const [first, setFirst] = useState<VdiTemplateRow | null>(null)
  const [form, setForm] = useState({ name: '', note: '', cores: '', memory: '' })
  const [refusal, setRefusal] = useState<TemplateBuildRefusal | null>(null)
  const [saving, setSaving] = useState(false)
  /** An answer for a dialog closed meanwhile is dropped. */
  const turn = useRef(0)

  useEffect(() => {
    if (!open || !template) return
    setFirst(template)
    setForm({ name: template.name, note: template.note ?? '', cores: template.cpu === null ? '' : `${template.cpu}`, memory: inGb(template.memory) })
    setRefusal(null)
    setSaving(false)

    return () => { turn.current++ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, template?.key])

  const set = (field: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setRefusal(null)
    setForm(f => ({ ...f, [field]: e.target.value }))
  }

  // Only the note is ours: the rest is that of a VM nobody sees now.
  const there = first?.presence === 'there'
  const cores = numberOf(form.cores)
  const memoryMb = Math.round(numberOf(form.memory) * 1024)
  const changed = {
    name: there && form.name !== first?.name,
    note: form.note.trim() !== (first?.note ?? ''),
    cores: there && form.cores !== (first?.cpu === null ? '' : `${first?.cpu}`),
    memory: there && form.memory !== inGb(first?.memory ?? null),
  }
  const wrong = {
    name: changed.name && (form.name.length > 63 || !VM_NAME.test(form.name)),
    cores: changed.cores && !isCores(cores),
    memory: changed.memory && !isMemory(memoryMb),
  }
  const valid = Object.values(changed).some(Boolean) && !Object.values(wrong).some(Boolean)

  const submit = async () => {
    if (!first) return
    const mine = turn.current
    setSaving(true)
    const refused = await onSubmit(first, {
      ...(changed.name && { name: form.name }),
      ...(changed.note && { note: form.note.trim() }),
      ...(changed.cores && { cores }),
      ...(changed.memory && { memoryMb }),
    })
    if (mine !== turn.current) return
    setSaving(false)
    if (refused) setRefusal(refused)
    else onClose()
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth='xs' fullWidth>
      <DialogTitle>{t('templates.editTitle', { name: first?.name ?? '' })}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={5}>
          {refusal && (
            <Alert severity='error'>
              {refusal.code === 'name_taken' ? t('templates.refusals.name_taken') : <ErrorText code={refusal.code} />}
              {refusal.violations?.map(v => <Box key={v}>{v}</Box>)}
            </Alert>
          )}
          <TextField
            size='small' fullWidth label={t('templates.newName')} value={form.name} onChange={set('name')} disabled={!there}
            error={wrong.name} helperText={t('templates.newNameHelp')} slotProps={{ htmlInput: { maxLength: 63, spellCheck: false } }}
          />
          <TextField size='small' fullWidth label={t('templates.note')} value={form.note} onChange={set('note')} slotProps={{ htmlInput: { maxLength: 200 } }} />
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
            <TextField size='small' label={t('templates.cores')} value={form.cores} onChange={set('cores')} disabled={!there} error={wrong.cores} slotProps={{ htmlInput: { inputMode: 'numeric' } }} />
            <TextField size='small' label={t('templates.memory')} value={form.memory} onChange={set('memory')} disabled={!there} error={wrong.memory} slotProps={{ htmlInput: { inputMode: 'decimal' } }} />
          </Box>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('templates.editHelp')}</Typography>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' disabled={!valid || saving} onClick={submit}>{t('common.save')}</Button>
      </DialogActions>
    </Dialog>
  )
}
