'use client'

import { useEffect, useMemo, useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, InputAdornment, MenuItem, Stack, Switch,
  TextField, Tooltip, Typography,
} from '@mui/material'

import SpiceReadiness from './SpiceReadiness'
import { SMALL_SELECT_SX, vdiErrorText, type VdiOptions, type VdiPoolRow } from './types'

export interface PoolBody {
  name: string
  connectionId?: string
  vdcId?: string | null
  templateVmid?: number
  templateNode?: string
  namePattern: string
  minSize: number
  maxSize: number
  spareCount: number
  maxConcurrentPerNode: number
  /** Left out when an edit does not change them. */
  protocols?: string[]
  /** Sent only with SSH: otherwise the server keeps the pool's port (or its default). */
  sshPort?: number
  /** CIDR. Sent only with SSH, and left out when an edit does not change them. */
  desktopNetworks?: string[]
  enabled: boolean
}

interface Props {
  open: boolean
  /** The pool to edit; absent to create one. */
  pool?: VdiPoolRow | null
  options: VdiOptions | null
  onClose: () => void
  /** Resolves to an error code of the API, or null once saved. */
  onSubmit: (body: PoolBody) => Promise<string | null>
}

const PROTOCOLS = ['novnc', 'spice', 'ssh'] as const

/** Limit of the API. */
const MAX_NETWORKS = 16

/**
 * Create or edit a VDI pool (roadmap#285). One setting per line. A vDC tenant
 * picks one of its vDCs, the others a cluster; connection, vDC and template
 * are fixed once the pool exists.
 */
export default function PoolDialog({ open, pool, options, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  const editing = !!pool
  const vdcMode = (options?.vdcs.length ?? 0) > 0

  const [name, setName] = useState('')
  const [location, setLocation] = useState('')
  const [template, setTemplate] = useState('')
  const [namePattern, setNamePattern] = useState('vdi-{n}')
  // Horizon's two modes: all desktops up front (minimum = maximum) or on demand (minimum 0, a reserve).
  const [provisionAll, setProvisionAll] = useState(false)
  const [switchTouched, setSwitchTouched] = useState(false)
  const [maxSize, setMaxSize] = useState(5)
  const [spareCount, setSpareCount] = useState(1)
  const [cap, setCap] = useState(2)
  const [protocols, setProtocols] = useState<string[]>(['novnc', 'spice'])
  const [sshPort, setSshPort] = useState(22)
  // What the admin typed; null until then: the networks of the pool, else those of its vDC.
  const [typedNetworks, setTypedNetworks] = useState<string | null>(null)
  const [enabled, setEnabled] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const locations = useMemo(
    () => (vdcMode ? (options?.vdcs ?? []).map(v => ({ id: v.id, name: v.name })) : (options?.connections ?? [])),
    [options, vdcMode],
  )
  const templates = useMemo(
    () => (options?.templates ?? []).filter(x => (vdcMode ? x.vdcId === location : x.connectionId === location)),
    [options, vdcMode, location],
  )

  useEffect(() => {
    if (!open) return
    setError(null)
    setSaving(false)
    setSwitchTouched(false)
    setTypedNetworks(null)
    if (pool) {
      setName(pool.name)
      setLocation(pool.vdcId ?? pool.connectionId)
      setTemplate(`${pool.templateVmid}`)
      setNamePattern(pool.namePattern)
      setProvisionAll(pool.minSize === pool.maxSize)
      setMaxSize(pool.maxSize)
      setSpareCount(pool.spareCount)
      setCap(pool.maxConcurrentPerNode)
      setProtocols(pool.protocols)
      setSshPort(pool.sshPort ?? 22)
      setEnabled(pool.enabled)
    } else {
      setName('')
      // The first location that has a template to clone, else the first one.
      const withTemplate = locations.find(l => (options?.templates ?? []).some(x => (vdcMode ? x.vdcId : x.connectionId) === l.id))
      setLocation((withTemplate ?? locations[0])?.id ?? '')
      setNamePattern('vdi-{n}')
      setProvisionAll(false)
      setMaxSize(5)
      setSpareCount(1)
      setCap(2)
      setProtocols(['novnc', 'spice'])
      setSshPort(22)
      setEnabled(true)
    }
  }, [open, pool, locations, options, vdcMode])

  // A new pool starts on the first template of its location.
  useEffect(() => {
    if (open && !editing && !templates.some(x => `${x.vmid}` === template)) setTemplate(templates[0] ? `${templates[0].vmid}` : '')
  }, [open, editing, templates, template])

  const spice = protocols.includes('spice')
  const ssh = protocols.includes('ssh')
  const sshPortValid = Number.isInteger(sshPort) && sshPort >= 1 && sshPort <= 65535
  const chosen = templates.find(x => `${x.vmid}` === template)
  const windows = chosen?.os === 'windows'
  const vdc = options?.vdcs.find(v => v.id === location)
  const knownNetworks = pool?.desktopNetworks.length ? pool.desktopNetworks : vdc?.networks ?? []
  const networksText = typedNetworks ?? knownNetworks.join('\n')
  const desktopNetworks = networksText.split(/[\s,]+/).filter(Boolean)
  const tooManyNetworks = desktopNetworks.length > MAX_NETWORKS
  let networksHelp = t('dialog.desktopNetworksHelp')
  if (tooManyNetworks) networksHelp = t('dialog.desktopNetworksLimit', { max: MAX_NETWORKS })
  // Whatever is typed would be refused: the networks of a vDC pool are inside its subnets.
  else if (vdc?.networks.length === 0) networksHelp = t('dialog.desktopNetworksNoSubnet')
  // An edit sends what it changes: the server checks SSH and its networks only then, so an old SSH pool without networks can still be renamed or paused.
  const protocolsChanged = !pool || protocols.length !== pool.protocols.length || protocols.some(p => !pool.protocols.includes(p))
  const networksChanged = !pool || desktopNetworks.join() !== pool.desktopNetworks.join()
  const networksValid = desktopNetworks.length > 0 && !tooManyNetworks && !windows
  const sshValid = !ssh || (sshPortValid && (networksValid || !(protocolsChanged || networksChanged)))
  const valid = name.trim() !== '' && protocols.length > 0 && namePattern.includes('{n}') && sshValid && (editing || (location !== '' && template !== ''))

  const submit = async () => {
    // An untouched switch keeps the pool's own minimum (capped by the maximum).
    const minSize = provisionAll ? maxSize : switchTouched || !pool ? 0 : Math.min(pool.minSize, maxSize)
    const body: PoolBody = { name: name.trim(), namePattern, minSize, maxSize, spareCount, maxConcurrentPerNode: cap, enabled }
    if (protocolsChanged) body.protocols = protocols
    if (ssh) body.sshPort = sshPort
    if (ssh && networksChanged) body.desktopNetworks = desktopNetworks
    if (!editing && chosen) {
      Object.assign(body, {
        connectionId: chosen.connectionId,
        vdcId: vdcMode ? location : null,
        templateVmid: chosen.vmid,
        templateNode: chosen.node,
      })
    }
    setSaving(true)
    const code = await onSubmit(body)
    setSaving(false)
    if (code) setError(code)
    else onClose()
  }

  const num = (set: (n: number) => void) => (e: React.ChangeEvent<HTMLInputElement>) => set(Math.max(0, Math.floor(Number(e.target.value) || 0)))

  return (
    <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{editing ? t('dialog.editTitle', { name: pool!.name }) : t('dialog.createTitle')}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={2.5}>
          {error && <Alert severity='error'>{vdiErrorText(t as any, error)}</Alert>}

          <TextField size='small' label={t('pools.name')} value={name} onChange={e => setName(e.target.value)} slotProps={{ htmlInput: { maxLength: 64 } }} fullWidth />

          <TextField
            select size='small' fullWidth disabled={editing} sx={SMALL_SELECT_SX}
            label={vdcMode ? t('dialog.vdc') : t('dialog.connection')}
            value={location}
            onChange={e => { setLocation(e.target.value); setTypedNetworks(null) }}
          >
            {locations.map(l => <MenuItem key={l.id} value={l.id}>{l.name}</MenuItem>)}
          </TextField>

          <TextField
            select size='small' fullWidth disabled={editing} sx={SMALL_SELECT_SX}
            label={t('pools.template')}
            value={template}
            onChange={e => setTemplate(e.target.value)}
            slotProps={{ input: { endAdornment: (
              <InputAdornment position='end' sx={{ mr: 3.5 }}>
                <Tooltip title={t('dialog.linkedCloneHelp')}><i className='ri-information-line' style={{ opacity: 0.6 }} /></Tooltip>
              </InputAdornment>
            ) } }}
          >
            {templates.map(x => <MenuItem key={`${x.connectionId}:${x.vmid}`} value={`${x.vmid}`}>{`${x.name} · #${x.vmid} · ${x.node}`}</MenuItem>)}
          </TextField>

          <TextField
            size='small' fullWidth label={t('dialog.namePattern')} value={namePattern}
            onChange={e => setNamePattern(e.target.value)}
            slotProps={{ input: { endAdornment: (
              <InputAdornment position='end'>
                <Tooltip title={t('dialog.namePatternHelp')}><i className='ri-information-line' style={{ opacity: 0.6 }} /></Tooltip>
              </InputAdornment>
            ) } }}
          />

          <Box>
            <FormControlLabel
              control={<Switch size='small' checked={provisionAll} onChange={e => { setProvisionAll(e.target.checked); setSwitchTouched(true) }} />}
              label={t('dialog.provisionAll')}
            />
            <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{t('dialog.provisionAllHelp')}</Typography>
          </Box>

          <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 2 }}>
            <TextField
              size='small' type='number' label={t('dialog.maxSize')} value={maxSize} onChange={num(setMaxSize)}
              helperText={t('dialog.maxSizeHelp')} slotProps={{ htmlInput: { min: 1, max: 500 } }}
            />
            <TextField
              size='small' type='number' label={t('dialog.spareCount')} value={spareCount} onChange={num(setSpareCount)} disabled={provisionAll}
              helperText={t('dialog.spareCountHelp')} slotProps={{ htmlInput: { min: 0, max: 100 } }}
            />
          </Box>

          <TextField
            select size='small' fullWidth sx={SMALL_SELECT_SX} label={t('dialog.maxConcurrentPerNode')}
            value={cap} onChange={e => setCap(Number(e.target.value))}
          >
            {[1, 2, 3, 4].map(n => <MenuItem key={n} value={n}>{n}</MenuItem>)}
          </TextField>

          <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            <Typography variant='body2' sx={{ minWidth: 120, color: 'text.secondary' }}>{t('dialog.protocols')}</Typography>
            {PROTOCOLS.map(p => (
              <FormControlLabel
                key={p}
                control={(
                  <Checkbox
                    size='small'
                    checked={protocols.includes(p)}
                    // Ticked already, it can still be unticked.
                    disabled={p === 'ssh' && windows && !ssh}
                    onChange={e => setProtocols(cur => (e.target.checked ? [...cur, p] : cur.filter(x => x !== p)))}
                  />
                )}
                label={t(`protocols.${p}`)}
              />
            ))}
            <FormControlLabel sx={{ ml: 'auto' }} control={<Switch size='small' checked={enabled} onChange={e => setEnabled(e.target.checked)} />} label={t('dialog.enabled')} />
          </Box>

          {windows && (
            <Typography variant='caption' sx={{ color: ssh ? 'error.main' : 'text.secondary' }}>{t('errors.ssh_windows_template')}</Typography>
          )}

          {ssh && (
            <>
              <TextField
                size='small' label={t('dialog.desktopNetworks')} value={networksText} onChange={e => setTypedNetworks(e.target.value)}
                error={desktopNetworks.length === 0 || tooManyNetworks}
                helperText={networksHelp} multiline minRows={2} maxRows={5} fullWidth
                slotProps={{ htmlInput: { spellCheck: false } }}
              />
              <TextField
                size='small' type='number' label={t('dialog.sshPort')} value={sshPort} onChange={e => setSshPort(Number(e.target.value))}
                error={!sshPortValid} helperText={t('dialog.sshPortHelp')} slotProps={{ htmlInput: { min: 1, max: 65535 } }}
              />
            </>
          )}

          {spice && <SpiceReadiness display={chosen?.display} />}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' disabled={!valid || saving} onClick={submit}>{t('common.save')}</Button>
      </DialogActions>
    </Dialog>
  )
}
