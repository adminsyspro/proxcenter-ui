'use client'

import { useEffect, useMemo, useRef, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Autocomplete, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Stack, TextField, Typography } from '@mui/material'

import { useSWRFetch } from '@/hooks/useSWRFetch'

import { ErrorText } from './PortalFields'
import { SMALL_SELECT_SX, type VdiOptions } from './types'

export interface TemplateBuildBody {
  connectionId: string
  vdcId?: string
  sourceVmid: number
  sourceNode: string
  name: string
  storage?: string
}

export type TemplateBuildRefusal = { code: string; violations?: string[] }

interface Props {
  open: boolean
  options: VdiOptions | null
  onClose: () => void
  /** Resolves to why the API refused, or null once the copy is asked for. */
  onSubmit: (body: TemplateBuildBody) => Promise<TemplateBuildRefusal | null>
}

/** A row of GET /api/v1/vms. */
interface Vm { connId: string; vmid: string; node: string; name: string; type: string; status: string; template: boolean; ostype?: string | null }

/** A VM name Proxmox accepts, as the API checks it. */
const VM_NAME = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/
/** Storages that hold no template. */
const NO_TEMPLATE = ['lvm', 'iscsi', 'iscsidirect']

/** The system Proxmox has in the settings of a VM; null when they were not read, or do not say. */
function systemOf({ ostype }: Vm): 'windows' | 'linux' | 'other' | null {
  if (!ostype) return null
  // `l24` and `l26`; the types of Windows are `win...`, and `wxp`, `w2k` and the like for the old ones.
  return ostype.startsWith('l') ? 'linux' : ostype.startsWith('w') ? 'windows' : 'other'
}

/** Prepare a template from an existing VM, Windows or Linux (roadmap#285). */
export default function TemplateBuildDialog({ open, options, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  const vdcMode = (options?.vdcs.length ?? 0) > 0
  const locations = useMemo(() => (vdcMode ? options?.vdcs : options?.connections) ?? [], [options, vdcMode])

  const [location, setLocation] = useState('')
  const [source, setSource] = useState<Vm | null>(null)
  const [name, setName] = useState('')
  const [storage, setStorage] = useState('')
  const [refusal, setRefusal] = useState<TemplateBuildRefusal | null>(null)
  const [saving, setSaving] = useState(false)

  const connectionId = vdcMode ? options?.vdcs.find(v => v.id === location)?.connectionId ?? '' : location
  const vms = useSWRFetch<{ data: { vms: Vm[] } }>(open && connectionId ? `/api/v1/vms?connId=${encodeURIComponent(connectionId)}` : null)
  const storages = useSWRFetch<{ data: Array<{ storage: string; type?: string }> }>(
    open && source ? `/api/v1/connections/${encodeURIComponent(connectionId)}/nodes/${encodeURIComponent(source.node)}/storages?content=images` : null,
  )
  const choices = (vms.data?.data?.vms ?? []).filter(v => v.connId === connectionId && v.type === 'qemu' && !v.template)
  const targets = Array.isArray(storages.data?.data) ? storages.data.data.filter(s => !NO_TEMPLATE.includes(s.type ?? '')) : []

  /** An answer for a dialog closed meanwhile is dropped. */
  const turn = useRef(0)

  useEffect(() => {
    if (!open) return
    setSource(null)
    setName('')
    setStorage('')
    setRefusal(null)
    setSaving(false)

    return () => { turn.current++ }
  }, [open])

  // A refusal is about what was selected when it came.
  useEffect(() => { setRefusal(null) }, [location, source, name, storage])

  useEffect(() => {
    if (open && !locations.some(l => l.id === location)) setLocation(locations[0]?.id ?? '')
  }, [open, locations, location])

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
    })
    if (mine !== turn.current) return
    setSaving(false)
    if (refused) setRefusal(refused)
    else onClose()
  }

  const refusalText = ({ code }: TemplateBuildRefusal) => {
    const key = `templates.refusals.${code === 'not_found' && vdcMode ? 'not_found_vdc' : code}`
    return t.has(key) ? t(key) : <ErrorText code={code} />
  }
  const systemText = (vm: Vm) => {
    const system = systemOf(vm)
    if (system === null) return t('templates.unknownSystem')
    return system === 'other' ? t('templates.otherSystem') : t(`templates.types.${system}`)
  }
  const label = (vm: Vm) => `${vm.name} · #${vm.vmid} · ${vm.node} · ${systemText(vm)}`
  // One whose system is not known may be chosen: the server reads it.
  const isOther = (vm: Vm) => systemOf(vm) === 'other'
  const isOn = (vm: Vm) => vm.status !== 'stopped'
  const sourceHelp = source && systemOf(source) === 'linux' ? t('templates.vmHelpLinux') : t('templates.vmHelp')

  return (
    <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t('templates.prepare')}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={2.5}>
          {refusal && (
            <Alert severity='error'>
              {refusalText(refusal)}
              {refusal.violations?.map(v => <Box key={v}>{v}</Box>)}
            </Alert>
          )}
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('templates.intro')}</Typography>

          <TextField
            select size='small' fullWidth sx={SMALL_SELECT_SX} label={vdcMode ? t('dialog.vdc') : t('dialog.connection')}
            value={location} onChange={e => { setLocation(e.target.value); setSource(null); setStorage('') }}
          >
            {locations.map(l => <MenuItem key={l.id} value={l.id}>{l.name}</MenuItem>)}
          </TextField>

          <Autocomplete
            size='small' options={choices} value={source} loading={vms.isLoading} noOptionsText={t('templates.noVm')}
            onChange={(_e, v) => { setSource(v); setStorage('') }}
            getOptionLabel={label}
            isOptionEqualToValue={(a, b) => a.vmid === b.vmid}
            getOptionDisabled={vm => isOther(vm) || isOn(vm)}
            renderOption={({ key, ...props }, vm) => (
              <Box component='li' key={key} {...props}>
                {!isOther(vm) && isOn(vm) ? `${label(vm)} · ${t('templates.notOff')}` : label(vm)}
              </Box>
            )}
            renderInput={params => <TextField {...params} label={t('templates.source')} helperText={vms.error ? t('templates.vmsError') : sourceHelp} />}
          />

          <TextField
            size='small' fullWidth label={t('templates.newName')} value={name} onChange={e => setName(e.target.value)}
            error={nameInvalid} helperText={t('templates.newNameHelp')} slotProps={{ htmlInput: { maxLength: 63, spellCheck: false } }}
          />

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
