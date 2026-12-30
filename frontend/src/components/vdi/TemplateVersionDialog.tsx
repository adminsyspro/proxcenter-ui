'use client'

import { useEffect, useRef, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField } from '@mui/material'

import SourceVmField, { useSourceVms, type SourceVm } from './SourceVmField'
import { BuildRefusal, type TemplateBuildRefusal } from './TemplateBuildDialog'
import { inGb, isCores, isMemory, numberOf } from './TemplateEditDialog'
import type { VdiTemplateRow } from './types'

export interface TemplateVersionBody { sourceVmid: number; sourceNode: string; note?: string; cores?: number; memoryMb?: number }

interface Props {
  open: boolean
  template: VdiTemplateRow | null
  onClose: () => void
  /** Resolves to why the API refused, or null once the copy is asked for. */
  onSubmit: (template: VdiTemplateRow, body: TemplateVersionBody) => Promise<TemplateBuildRefusal | null>
}

/** Prepare the next version of a template, from its source VM or another one. */
export default function TemplateVersionDialog({ open, template, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  /** The template when the form opened: the list is read again under it. */
  const [first, setFirst] = useState<VdiTemplateRow | null>(null)
  /** Undefined: nothing chosen, so that of the last version. */
  const [chosen, setChosen] = useState<SourceVm | null | undefined>(undefined)
  const [form, setForm] = useState({ note: '', cores: '', memory: '' })
  const [refusal, setRefusal] = useState<TemplateBuildRefusal | null>(null)
  const [saving, setSaving] = useState(false)
  const { choices, vms } = useSourceVms(open && template ? template.connectionId : '')
  /** An answer for a dialog closed meanwhile is dropped. */
  const turn = useRef(0)

  useEffect(() => {
    if (!open || !template) return
    setFirst(template)
    setChosen(undefined)
    setForm({ note: '', cores: template.cpu === null ? '' : `${template.cpu}`, memory: inGb(template.memory) })
    setRefusal(null)
    setSaving(false)

    return () => { turn.current++ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, template?.key])

  const last = choices.find(vm => vm.vmid === `${first?.source?.vmid}`)
  const source = chosen === undefined ? last ?? null : chosen
  const off = source?.status === 'stopped'
  const cores = numberOf(form.cores)
  // As it is shown, it is rounded: untouched, it is that of the template to the megabyte.
  const untouched = first?.memory != null && form.memory === inGb(first.memory)
  const memoryMb = untouched ? Math.round(first.memory! / 1024 ** 2) : Math.round(numberOf(form.memory) * 1024)
  // Left empty: as its source.
  const wrong = { cores: form.cores.trim() !== '' && !isCores(cores), memory: form.memory.trim() !== '' && !isMemory(memoryMb) }

  const set = (field: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setRefusal(null)
    setForm(f => ({ ...f, [field]: e.target.value }))
  }

  const submit = async () => {
    if (!first || !source) return
    const mine = turn.current
    setSaving(true)
    const refused = await onSubmit(first, {
      sourceVmid: Number(source.vmid),
      sourceNode: source.node,
      ...(form.note.trim() && { note: form.note.trim() }),
      ...(form.cores.trim() && { cores }),
      ...(form.memory.trim() && { memoryMb }),
    })
    if (mine !== turn.current) return
    setSaving(false)
    if (refused) setRefusal(refused)
    else onClose()
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t('templates.newVersionOf', { name: first?.name ?? '' })}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={5}>
          {refusal && <BuildRefusal refusal={refusal} inVdc={!!first?.vdcId} />}
          <SourceVmField
            choices={choices} value={source} loading={vms.isLoading} failed={!!vms.error} onChange={vm => { setRefusal(null); setChosen(vm) }}
            help={source && !off ? `${t('templates.versionHelp')} (${t('templates.notOff')})` : t('templates.versionHelp')}
          />
          <TextField size='small' fullWidth label={t('templates.note')} value={form.note} onChange={set('note')} slotProps={{ htmlInput: { maxLength: 200 } }} />
          <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
            <TextField size='small' label={t('templates.cores')} value={form.cores} onChange={set('cores')} error={wrong.cores} slotProps={{ htmlInput: { inputMode: 'numeric' } }} />
            <TextField size='small' label={t('templates.memory')} value={form.memory} onChange={set('memory')} error={wrong.memory} slotProps={{ htmlInput: { inputMode: 'decimal' } }} />
          </Box>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' disabled={!off || wrong.cores || wrong.memory || saving} onClick={submit}>
          {t('templates.prepareVersion', { version: (first?.versions[0]?.version ?? 0) + 1 })}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
