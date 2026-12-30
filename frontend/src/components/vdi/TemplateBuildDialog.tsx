'use client'

import { useEffect, useMemo, useRef, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Stack, TextField, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { NodeGlyph } from '@/components/ui/glyphs'
import { useSWRFetch } from '@/hooks/useSWRFetch'

import { ErrorText } from './PortalFields'
import SourceVmField, { useSourceVms, type SourceVm } from './SourceVmField'
import { SMALL_SELECT_SX, type VdiOptions } from './types'

export interface TemplateBuildBody {
  connectionId: string
  vdcId?: string
  sourceVmid: number
  sourceNode: string
  name: string
  storage?: string
  note?: string
}

export type TemplateBuildRefusal = { code: string; violations?: string[] }

interface Props {
  open: boolean
  options: VdiOptions | null
  onClose: () => void
  /** Resolves to why the API refused, or null once the copy is asked for. */
  onSubmit: (body: TemplateBuildBody) => Promise<TemplateBuildRefusal | null>
}

/** A VM name Proxmox accepts, as the API checks it. */
export const VM_NAME = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/
/** Storages that hold no template. */
const NO_TEMPLATE = ['lvm', 'iscsi', 'iscsidirect']

/** Why a copy was not started. */
export function BuildRefusal({ refusal: { code, violations }, inVdc }: { refusal: TemplateBuildRefusal; inVdc: boolean }) {
  const t = useTranslations('vdi')
  const key = `templates.refusals.${code === 'not_found' && inVdc ? 'not_found_vdc' : code}`

  return (
    <Alert severity='error'>
      {t.has(key as any) ? t(key as any) : <ErrorText code={code} />}
      {violations?.map(v => <Box key={v}>{v}</Box>)}
    </Alert>
  )
}

/** Prepare a template from an existing VM, Windows or Linux (roadmap#285). */
export default function TemplateBuildDialog({ open, options, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  const theme = useTheme()
  const vdcMode = (options?.vdcs.length ?? 0) > 0
  const locations = useMemo(() => (vdcMode ? options?.vdcs : options?.connections) ?? [], [options, vdcMode])

  const [location, setLocation] = useState('')
  const [source, setSource] = useState<SourceVm | null>(null)
  const [name, setName] = useState('')
  const [storage, setStorage] = useState('')
  const [note, setNote] = useState('')
  const [refusal, setRefusal] = useState<TemplateBuildRefusal | null>(null)
  const [saving, setSaving] = useState(false)

  const connectionId = vdcMode ? options?.vdcs.find(v => v.id === location)?.connectionId ?? '' : location
  const { choices, vms } = useSourceVms(open ? connectionId : '')
  const storages = useSWRFetch<{ data: Array<{ storage: string; type?: string }> }>(
    open && source ? `/api/v1/connections/${encodeURIComponent(connectionId)}/nodes/${encodeURIComponent(source.node)}/storages?content=images` : null,
  )
  const targets = Array.isArray(storages.data?.data) ? storages.data.data.filter(s => !NO_TEMPLATE.includes(s.type ?? '')) : []

  /** An answer for a dialog closed meanwhile is dropped. */
  const turn = useRef(0)

  useEffect(() => {
    if (!open) return
    setSource(null)
    setName('')
    setStorage('')
    setNote('')
    setRefusal(null)
    setSaving(false)

    return () => { turn.current++ }
  }, [open])

  // A refusal is about what was selected when it came.
  useEffect(() => { setRefusal(null) }, [location, source, name, storage])

  useEffect(() => {
    if (!open || locations.some(l => l.id === location)) return
    // One that answers first: the machines of the others cannot be listed.
    setLocation((options?.connections.find(c => !vdcMode && c.online) ?? locations[0])?.id ?? '')
  }, [open, locations, location, options, vdcMode])

  const nameInvalid = name !== '' && (name.length > 63 || !VM_NAME.test(name))
  const valid = !!source && name !== '' && !nameInvalid

  const submit = async () => {
    const mine = turn.current
    setSaving(true)
    const refused = await onSubmit({
      connectionId,
      ...(vdcMode && { vdcId: location }),
      sourceVmid: Number(source!.vmid),
      sourceNode: source!.node,
      name,
      ...(storage && { storage }),
      ...(note.trim() && { note: note.trim() }),
    })
    if (mine !== turn.current) return
    setSaving(false)
    if (refused) setRefusal(refused)
    else onClose()
  }

  const clusterStatus = (id: string) => {
    const online = options?.connections.find(c => c.id === id)?.online
    return online === undefined ? undefined : online ? 'online' : 'offline'
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t('templates.prepare')}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={2.5}>
          {refusal && <BuildRefusal refusal={refusal} inVdc={vdcMode} />}
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('templates.intro')}</Typography>

          <TextField
            select size='small' fullWidth sx={SMALL_SELECT_SX} label={vdcMode ? t('dialog.vdc') : t('dialog.connection')}
            value={location} onChange={e => { setLocation(e.target.value); setSource(null); setStorage('') }}
          >
            {locations.map(l => (
              <MenuItem key={l.id} value={l.id}>
                <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                  {vdcMode
                    ? <i className='ri-cloud-line' style={{ fontSize: 16, opacity: 0.8 }} />
                    : <NodeGlyph status={clusterStatus(l.id)} dark={theme.palette.mode === 'dark'} dotBorder={theme.palette.background.paper} testId={`vdi-cluster-${l.id}`} />}
                  {l.name}
                </Box>
              </MenuItem>
            ))}
          </TextField>

          <SourceVmField choices={choices} value={source} loading={vms.isLoading} failed={!!vms.error} onChange={v => { setSource(v); setStorage('') }} />

          <TextField
            size='small' fullWidth label={t('templates.newName')} value={name} onChange={e => setName(e.target.value)}
            error={nameInvalid} helperText={t('templates.newNameHelp')} slotProps={{ htmlInput: { maxLength: 63, spellCheck: false } }}
          />

          <TextField size='small' fullWidth label={t('templates.note')} value={note} onChange={e => setNote(e.target.value)} slotProps={{ htmlInput: { maxLength: 200 } }} />

          <TextField
            select size='small' fullWidth sx={SMALL_SELECT_SX} label={t('templates.storage')} value={storage} disabled={!source}
            onChange={e => setStorage(e.target.value)} slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
          >
            <MenuItem value=''>{t('templates.sameStorage')}</MenuItem>
            {targets.map(s => <MenuItem key={s.storage} value={s.storage}>{s.storage}</MenuItem>)}
          </TextField>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' disabled={!valid || saving} onClick={submit}>{t('templates.start')}</Button>
      </DialogActions>
    </Dialog>
  )
}
