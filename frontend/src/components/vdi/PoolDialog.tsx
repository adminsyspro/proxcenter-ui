'use client'

import { useEffect, useId, useMemo, useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, InputAdornment, MenuItem, Radio,
  RadioGroup, Stack, Switch, TextField, Tooltip, Typography,
} from '@mui/material'

import SpiceReadiness from './SpiceReadiness'
import { ErrorText } from './PortalFields'
import { SMALL_SELECT_SX, type VdiOptions, type VdiPoolRow } from './types'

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
  protocols: string[]
  /** CIDR. Left out when an edit does not change them: the pool keeps its own, unchecked. */
  desktopNetworks?: string[]
  /** The Active Directory the desktops join, null for none. Left out when an edit does not change it. */
  domainId?: string | null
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

const PROTOCOLS = ['rdp', 'novnc', 'spice'] as const

/** Limit of the API. */
const MAX_NETWORKS = 16

/**
 * Create or edit a VDI pool (roadmap#285). One setting per line. A vDC tenant
 * picks one of its vDCs, the others a cluster; connection, vDC and template
 * are fixed once the pool exists, the Windows account of the users once it has
 * a desktop.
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
  const [networksText, setNetworksText] = useState('')
  const [domainId, setDomainId] = useState<string | null>(null)
  const [enabled, setEnabled] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const rdpReasonId = useId()
  const accountId = useId()
  const accountFixedId = useId()
  const domainHelpId = useId()

  const locations = useMemo(
    () => (vdcMode ? (options?.vdcs ?? []).map(v => ({ id: v.id, name: v.name })) : (options?.connections ?? [])),
    [options, vdcMode],
  )
  const templates = useMemo(
    () => (options?.templates ?? []).filter(x => (vdcMode ? x.vdcId === location : x.connectionId === location)),
    [options, vdcMode, location],
  )

  // Only on opening, or for another pool: the options and the pool list are read
  // again while the form is being filled, and what is typed must stay.
  useEffect(() => {
    if (!open) return
    setError(null)
    setSaving(false)
    setSwitchTouched(false)
    setNetworksText(pool?.desktopNetworks.join('\n') ?? '')
    setDomainId(pool?.domainId ?? null)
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
      setEnabled(pool.enabled)
    } else {
      setName('')
      setLocation('')
      setTemplate('')
      setNamePattern('vdi-{n}')
      setProvisionAll(false)
      setMaxSize(5)
      setSpareCount(1)
      setCap(2)
      setProtocols(['novnc', 'spice'])
      setEnabled(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pool?.id])

  // A new pool starts on the first location that has a template to clone, and on its first template.
  useEffect(() => {
    if (!open || editing || locations.some(l => l.id === location)) return
    const withTemplate = locations.find(l => (options?.templates ?? []).some(x => (vdcMode ? x.vdcId : x.connectionId) === l.id))
    const first = (withTemplate ?? locations[0])?.id
    if (first) setLocation(first)
  }, [open, editing, locations, location, options, vdcMode])

  useEffect(() => {
    if (open && !editing && !templates.some(x => `${x.vmid}` === template)) setTemplate(templates[0] ? `${templates[0].vmid}` : '')
  }, [open, editing, templates, template])

  const spice = protocols.includes('spice')
  const chosen = templates.find(x => `${x.vmid}` === template)
  const vdc = options?.vdcs.find(v => v.id === location)
  const rdp = protocols.includes('rdp')
  // An unreadable template counts as neither Windows nor Linux: no RDP, as for the API.
  const linux = chosen?.os?.type === 'linux'
  const rdpSystem = linux || chosen?.os?.type === 'windows'
  const toggle = (p: string, on: boolean) => {
    setProtocols(cur => (on ? [...cur, p] : cur.filter(x => x !== p)))
    if (p === 'rdp' && on && !networksText.trim() && options?.allowedNetworks?.length) setNetworksText(options.allowedNetworks.join('\n'))
  }
  const desktopNetworks = networksText.split(/[\s,]+/).filter(Boolean)
  const tooManyNetworks = desktopNetworks.length > MAX_NETWORKS
  let networksHelp = t(rdp ? 'dialog.rdpNetworksHelp' : 'dialog.desktopNetworksHelp')
  if (tooManyNetworks) networksHelp = t('dialog.desktopNetworksLimit', { max: MAX_NETWORKS })
  // Whatever is typed would be refused: the networks of a vDC pool are inside its subnets.
  else if (vdc?.networks.length === 0) networksHelp = t('dialog.desktopNetworksNoSubnet')
  // The server checks the networks it is sent: a pool whose networks it would refuse today can still be renamed or paused.
  const networksChanged = desktopNetworks.join() !== (pool?.desktopNetworks.join() ?? '')
  // Whatever the state of the desktop, as the server does: the total counts those being deleted too.
  const accountFixed = !!pool && pool.counts.total > 0
  const storedDomain = pool?.domainId ?? null
  // A Linux desktop joins no domain.
  const chosenDomain = accountFixed ? storedDomain : rdp && !linux ? domainId : null
  // The pool may have one that is no longer lent to its tenant.
  const domains = [...(options?.domains ?? []), ...(storedDomain && !options?.domains?.some(d => d.id === storedDomain) ? [{ id: storedDomain, name: options ? t('pools.domainUnknown') : '…' }] : [])]
  const valid = name.trim() !== '' && protocols.length > 0 && namePattern.includes('{n}') && !tooManyNetworks && (!rdp || desktopNetworks.length > 0)
    && (editing || (location !== '' && template !== '' && (!rdp || rdpSystem)))

  const submit = async () => {
    // An untouched switch keeps the pool's own minimum (capped by the maximum).
    const minSize = provisionAll ? maxSize : switchTouched || !pool ? 0 : Math.min(pool.minSize, maxSize)
    const body: PoolBody = { name: name.trim(), namePattern, minSize, maxSize, spareCount, maxConcurrentPerNode: cap, protocols, enabled }
    if (networksChanged) body.desktopNetworks = desktopNetworks
    if (chosenDomain !== storedDomain) body.domainId = chosenDomain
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
          {error && (
            <Alert severity='error'>
              <ErrorText code={error} />
              {t.has(`remedies.${error}`) && <Box>{t(`remedies.${error}`)}</Box>}
            </Alert>
          )}

          <TextField size='small' label={t('pools.name')} value={name} onChange={e => setName(e.target.value)} slotProps={{ htmlInput: { maxLength: 64 } }} fullWidth />

          <TextField
            select size='small' fullWidth disabled={editing} sx={SMALL_SELECT_SX}
            label={vdcMode ? t('dialog.vdc') : t('dialog.connection')}
            value={location}
            onChange={e => { setLocation(e.target.value); setNetworksText('') }}
          >
            {locations.map(l => <MenuItem key={l.id} value={l.id}>{l.name}</MenuItem>)}
          </TextField>

          <TextField
            select size='small' fullWidth disabled={editing} sx={SMALL_SELECT_SX}
            label={t('pools.template')}
            value={template}
            onChange={e => setTemplate(e.target.value)}
            slotProps={{ input: { endAdornment: (
              <InputAdornment position='end' sx={{ mr: 5 }}>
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

          <Box>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 2 }}>
              <Typography variant='body2' sx={{ minWidth: 120, color: 'text.secondary' }}>{t('dialog.protocols')}</Typography>
              {PROTOCOLS.map(p => (
                <FormControlLabel
                  key={p}
                  disabled={p === 'rdp' && !rdpSystem && !rdp}
                  control={<Checkbox
                    size='small' checked={protocols.includes(p)} onChange={e => toggle(p, e.target.checked)}
                    inputProps={{ 'aria-describedby': p === 'rdp' && !rdpSystem && template !== '' ? rdpReasonId : undefined }}
                  />}
                  label={t(`protocols.${p}`)}
                />
              ))}
              <FormControlLabel sx={{ ml: 'auto' }} control={<Switch size='small' checked={enabled} onChange={e => setEnabled(e.target.checked)} />} label={t('dialog.enabled')} />
            </Box>
            {!rdpSystem && template !== '' && <Typography id={rdpReasonId} variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{t('dialog.rdpNeedsSystem')}</Typography>}
            {rdp && (
              <>
                <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{t(linux ? 'dialog.linuxTemplateHelp' : 'dialog.rdpLicenceHelp')}</Typography>
                <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{t('dialog.rdpPrepareHelp')}</Typography>
                {linux && <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{t('dialog.linuxAccountHelp')}</Typography>}
                {linux && (spice || protocols.includes('novnc')) && <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{t('dialog.linuxConsoleHelp')}</Typography>}
              </>
            )}
          </Box>

          {rdp && !linux && (
            <Box>
              <Typography id={accountId} variant='body2' sx={{ color: 'text.secondary' }}>{t('dialog.accountTitle')}</Typography>
              {accountFixed && <Typography id={accountFixedId} variant='body2' sx={{ mt: 1 }}>{t('dialog.accountFixed')}</Typography>}
              <RadioGroup
                aria-labelledby={accountId} aria-describedby={accountFixed ? accountFixedId : undefined}
                value={domainId ? 'domain' : 'automatic'} onChange={(_e, v) => setDomainId(v === 'domain' ? domains[0].id : null)}
              >
                <FormControlLabel value='automatic' disabled={accountFixed} control={<Radio size='small' />} label={t('dialog.accountAutomatic')} />
                <Typography variant='caption' sx={{ color: 'text.secondary', pl: '17px' }}>{t('dialog.rdpAccountHelp')}</Typography>
                <FormControlLabel
                  value='domain' disabled={accountFixed || domains.length === 0}
                  control={<Radio size='small' slotProps={{ input: { 'aria-describedby': domainHelpId } }} />} label={t('dialog.accountDomain')}
                />
                <Typography id={domainHelpId} variant='caption' sx={{ color: 'text.secondary', pl: '17px' }}>
                  {t(options && domains.length === 0 ? 'dialog.noDomain' : 'dialog.accountDomainHelp')}
                </Typography>
              </RadioGroup>
              {domainId && (
                <TextField
                  select size='small' fullWidth disabled={accountFixed} sx={{ ...SMALL_SELECT_SX, mt: 3 }} label={t('dialog.domain')}
                  value={domainId} onChange={e => setDomainId(e.target.value)} helperText={t('dialog.domainNetworksHelp')}
                >
                  {domains.map(d => <MenuItem key={d.id} value={d.id}>{d.name}</MenuItem>)}
                </TextField>
              )}
            </Box>
          )}

          <TextField
            size='small' label={t('dialog.desktopNetworks')} value={networksText} onChange={e => setNetworksText(e.target.value)}
            error={tooManyNetworks} helperText={networksHelp} placeholder={vdc?.networks.join('\n')}
            multiline minRows={2} maxRows={5} fullWidth slotProps={{ htmlInput: { spellCheck: false } }}
          />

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
