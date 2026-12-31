'use client'

import { useEffect, useId, useMemo, useState } from 'react'

import NextLink from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, InputAdornment, Link, MenuItem, Radio,
  alpha, RadioGroup, Stack, Switch, Tab, Tabs, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography, useMediaQuery,
} from '@mui/material'

import AppsPoolFields, { AppsNotice, appsSettingsValid, NEW_APPS } from './AppsPoolFields'
import { RefusalText } from './PortalFields'
import SecurityRulesFields, { clipboardWay, securityOf, type SecurityRules } from './SecurityRulesFields'
import SessionRulesFields, { delayText, rulesBody, rulesOf, type SessionRules } from './SessionRulesFields'
import { machineOf, SMALL_SELECT_SX, type VdiOptions, type VdiPoolRow, type VdiPoolType } from './types'

/** The fields of one type are never sent with those of the other: the server refuses such a body. */
export interface PoolBody extends Partial<SessionRules>, Partial<SecurityRules> {
  /** Only to create: a pool keeps its type. */
  type?: VdiPoolType
  name: string
  connectionId?: string
  vdcId?: string | null
  templateVmid?: number
  templateNode?: string
  namePattern: string
  minSize?: number
  maxSize?: number
  spareCount?: number
  serverCount?: number
  sessionsPerServer?: number
  /** Null for none: Windows is then on trial. */
  licenseServer?: string | null
  maxConcurrentPerNode: number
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
  /** The template a new pool starts with; the list of them may not have it yet. */
  template?: { connectionId: string; vdcId: string | null; vmid: number; server: boolean } | null
  options: VdiOptions | null
  /** `options` is being read again. */
  reading?: boolean
  onClose: () => void
  /** Resolves to an error code of the API, or null once saved. */
  onSubmit: (body: PoolBody) => Promise<string | null>
}

/** Limit of the API. */
const MAX_NETWORKS = 16

/** The parts of the form, listed on its left. */
const PARTS = { general: 'ri-settings-3-line', sessions: 'ri-time-line', security: 'ri-shield-keyhole-line' } as const
type Part = keyof typeof PARTS

const NO_TEMPLATE: Record<VdiPoolType, string> = { persistent: '', apps: '' }

/**
 * Create or edit a VDI pool (roadmap#285): desktops, or the shared servers of
 * published applications. Its parts are listed on the left, each with what it
 * says now, and one setting per line on the right. A vDC tenant picks one of its
 * vDCs, the others a cluster; type, connection, vDC and template are fixed once
 * the pool exists, the Windows account of the users once it has a desktop. A
 * pool made before RDP has nothing of RDP to set.
 */
export default function PoolDialog({ open, pool, template: given, options, reading, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  const editing = !!pool
  // Made before RDP, and so for good: the server applies it no RDP rule.
  const old = !!pool && !pool.protocols.includes('rdp')
  const vdcMode = (options?.vdcs.length ?? 0) > 0

  const [newType, setType] = useState<VdiPoolType>('persistent')
  const type = pool ? pool.type ?? 'persistent' : newType
  const apps = type === 'apps'
  const [appsSettings, setAppsSettings] = useState(NEW_APPS)
  const [name, setName] = useState('')
  const [location, setLocation] = useState('')
  // One for each type: a Linux template left out of the list of the servers is still there for the desktops.
  const [picked, setPicked] = useState(NO_TEMPLATE)
  const template = picked[type]
  const [namePattern, setNamePattern] = useState('vdi-{n}')
  // Horizon's two modes: all desktops up front (minimum = maximum) or on demand (minimum 0, a reserve).
  const [provisionAll, setProvisionAll] = useState(false)
  const [switchTouched, setSwitchTouched] = useState(false)
  const [maxSize, setMaxSize] = useState(5)
  const [spareCount, setSpareCount] = useState(1)
  const [cap, setCap] = useState(2)
  // null until typed: the pool's networks, or those a new pool is offered.
  const [typedNetworks, setTypedNetworks] = useState<string | null>(null)
  const [domainId, setDomainId] = useState<string | null>(null)
  // Servers always have one: the first offered, until another is chosen.
  const [appsDomainId, setAppsDomainId] = useState<string | null>(null)
  const [enabled, setEnabled] = useState(true)
  const [part, setPart] = useState<Part>('general')
  // One for each type, as the template: their first values are not the same.
  const [rules, setRules] = useState({ persistent: rulesOf('persistent'), apps: rulesOf('apps') })
  const [security, setSecurity] = useState(securityOf())
  const narrow = useMediaQuery('(max-width:700px)')
  const partsId = useId()
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  /** The form has its first values: nothing is chosen for the administrator before. */
  const [ready, setReady] = useState(false)
  const accountId = useId()
  const accountFixedId = useId()
  const domainHelpId = useId()

  const locations = useMemo(
    () => (vdcMode ? (options?.vdcs ?? []).map(v => ({ id: v.id, name: v.name })) : (options?.connections ?? [])),
    [options, vdcMode],
  )
  // No published application on Linux. A template that could not be read stays in the list, and what is needed is said.
  const templates = useMemo(
    () => (options?.templates ?? []).filter(x => (vdcMode ? x.vdcId === location : x.connectionId === location) && !(apps && x.os?.type === 'linux')),
    [options, vdcMode, location, apps],
  )

  // Only on opening, or for another pool: the options and the pool list are read
  // again while the form is being filled, and what is typed must stay.
  useEffect(() => {
    setReady(open)
    if (!open) return
    setError(null)
    setSaving(false)
    setSwitchTouched(false)
    setPart('general')
    setRules({ persistent: rulesOf('persistent', pool), apps: rulesOf('apps', pool) })
    setSecurity(securityOf(pool))
    setTypedNetworks(null)
    setDomainId(pool?.domainId ?? null)
    setAppsDomainId(pool?.domainId ?? null)
    setType(given?.server ? 'apps' : 'persistent')
    setAppsSettings(pool?.type === 'apps' ? { serverCount: pool.maxSize, sessionsPerServer: pool.sessionsPerServer ?? NEW_APPS.sessionsPerServer, licenseServer: pool.licenseServer ?? '' } : NEW_APPS)
    if (pool) {
      setName(pool.name)
      setLocation(pool.vdcId ?? pool.connectionId)
      setPicked({ persistent: `${pool.templateVmid}`, apps: `${pool.templateVmid}` })
      setNamePattern(pool.namePattern)
      setProvisionAll(pool.minSize === pool.maxSize)
      setMaxSize(pool.maxSize)
      setSpareCount(pool.spareCount)
      setCap(pool.maxConcurrentPerNode)
      setEnabled(pool.enabled)
    } else {
      setName('')
      setLocation(given ? given.vdcId ?? given.connectionId : '')
      setPicked(given ? { persistent: `${given.vmid}`, apps: `${given.vmid}` } : NO_TEMPLATE)
      setNamePattern('vdi-{n}')
      setProvisionAll(false)
      setMaxSize(5)
      setSpareCount(1)
      setCap(2)
      setEnabled(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pool?.id])

  // A new pool starts on the first location that has a template to clone, and on its first template.
  useEffect(() => {
    if (!open || !ready || editing || locations.some(l => l.id === location)) return
    const withTemplate = locations.find(l => (options?.templates ?? []).some(x => (vdcMode ? x.vdcId : x.connectionId) === l.id))
    const first = (withTemplate ?? locations[0])?.id
    if (first) setLocation(first)
  }, [open, ready, editing, locations, location, options, vdcMode])

  // Never another one in the place of the template that was asked for, while the list is read.
  const awaited = !!given && template === `${given.vmid}` && location === (given.vdcId ?? given.connectionId)
    && !options?.templates.some(x => x.connectionId === given.connectionId && x.vmid === given.vmid)

  useEffect(() => {
    if (open && ready && !editing && !awaited && !templates.some(x => `${x.vmid}` === template)) setPicked(p => ({ ...p, [type]: templates[0] ? `${templates[0].vmid}` : '' }))
  }, [open, ready, editing, awaited, templates, template, type])

  const chosen = templates.find(x => `${x.vmid}` === template)
  const vdc = options?.vdcs.find(v => v.id === location)
  // An unreadable template counts as neither Windows nor Linux, as for the API.
  const linux = chosen?.os?.type === 'linux'
  const fits = chosen?.os?.type === 'windows' || (linux && !apps)
  // An existing pool keeps its template, whatever can be read of it now.
  let templateHelp: string | undefined
  if (awaited) templateHelp = reading ? undefined : t('errors.template_not_found')
  else if (!editing && !fits && apps && options) templateHelp = t('dialog.serverTemplate')
  else if (!editing && !fits && template !== '') templateHelp = t('dialog.rdpNeedsSystem')
  // In a vDC only part of what the provider allows may be taken.
  const proposable = (vdcMode ? vdc?.proposedNetworks : options?.allowedNetworks) ?? []
  // Over the limit none is filled in: cutting the list would choose for the administrator.
  const tooManyToPropose = proposable.length > MAX_NETWORKS
  const networksText = typedNetworks ?? (pool ? pool.desktopNetworks : tooManyToPropose ? [] : proposable).join('\n')
  const desktopNetworks = networksText.split(/[\s,]+/).filter(Boolean)
  const tooManyNetworks = desktopNetworks.length > MAX_NETWORKS
  let networksHelp = t(apps ? 'dialog.serverNetworksHelp' : 'dialog.rdpNetworksHelp')
  if (tooManyNetworks) networksHelp = t('dialog.desktopNetworksLimit', { max: MAX_NETWORKS })
  // Whatever is typed would be refused: the networks of a vDC pool are inside its subnets.
  else if (vdc?.networks.length === 0) networksHelp = t('dialog.desktopNetworksNoSubnet')
  // The server checks the networks it is sent: a pool whose networks it would refuse today can still be renamed or paused.
  const networksChanged = desktopNetworks.join() !== (pool?.desktopNetworks.join() ?? '')
  // Whatever the state of the desktop, as the server does: the total counts those being deleted too.
  const accountFixed = !!pool && pool.counts.total > 0
  const storedDomain = pool?.domainId ?? null
  // The pool may have one that is no longer lent to its tenant.
  const domains = [...(options?.domains ?? []), ...(storedDomain && !options?.domains?.some(d => d.id === storedDomain) ? [{ id: storedDomain, name: options ? t('pools.domainUnknown') : '…' }] : [])]
  const firstDomainId = domains[0]?.id
  // Kept once shown, as the template is: the list is read again under the form.
  useEffect(() => {
    if (open && apps && appsDomainId === null && firstDomainId) setAppsDomainId(firstDomainId)
  }, [open, apps, appsDomainId, firstDomainId])

  let chosenDomain = domainId
  if (old || accountFixed) chosenDomain = storedDomain
  // One whose loan has ended has to be replaced by hand.
  else if (apps) chosenDomain = domains.find(d => d.id === appsDomainId)?.id ?? null
  // A Linux desktop joins no domain.
  else if (linux) chosenDomain = null
  const valid = name.trim() !== '' && namePattern.includes('{n}') && !tooManyNetworks && (old || desktopNetworks.length > 0)
    && (editing || (location !== '' && template !== '' && fits)) && (!apps || (chosenDomain !== null && appsSettingsValid(appsSettings)))

  /** For the other type too, that only servers cannot do without. */
  const chooseDomain = (id: string | null) => {
    setDomainId(id)
    if (id) setAppsDomainId(id)
  }

  /** The settings of the chosen type alone. */
  const sizes = () => {
    if (apps) return { ...appsSettings, licenseServer: appsSettings.licenseServer.trim() || null }
    // An untouched switch keeps the pool's own minimum (capped by the maximum).
    const minSize = provisionAll ? maxSize : switchTouched || !pool ? 0 : Math.min(pool.minSize, maxSize)
    return { minSize, maxSize, spareCount }
  }

  const submit = async () => {
    const body: PoolBody = { name: name.trim(), namePattern, ...sizes(), maxConcurrentPerNode: cap, enabled, ...(!old && { ...rulesBody(type, rules[type]), ...security }) }
    if (networksChanged) body.desktopNetworks = desktopNetworks
    if (chosenDomain !== storedDomain) body.domainId = chosenDomain
    if (!editing && chosen) {
      Object.assign(body, {
        type,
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

  const summaries: Record<Part, string> = {
    general: apps ? t('dialog.summary.servers', { servers: appsSettings.serverCount, sessions: appsSettings.sessionsPerServer })
      : provisionAll ? t('dialog.summary.allDesktops', { max: maxSize }) : t('dialog.summary.desktops', { max: maxSize, spare: spareCount }),
    sessions: delayText(t, 'dialog.summary', rules[type].signOutMinutes),
    security: t(`dialog.summary.clipboard.${clipboardWay(security)}`),
  }
  const refusal = error && <Alert severity='error' sx={{ mb: 2.5 }}><RefusalText code={error} about={machineOf({ type })} /></Alert>

  const general = (
    <Stack spacing={2.5}>
      {editing ? (
        <Box data-testid='vdi-pool-type'>
          <Typography variant='caption' sx={{ display: 'block', color: 'text.secondary' }}>{t('pools.type')}</Typography>
          <Typography variant='body2'>{t(`pools.types.${type}`)}</Typography>
        </Box>
      ) : (
        <ToggleButtonGroup exclusive size='small' aria-label={t('pools.type')} value={type} onChange={(_e, v: VdiPoolType | null) => { if (v) setType(v) }}>
          <ToggleButton value='persistent' sx={{ textTransform: 'none', gap: 0.75 }}><i className='ri-macbook-line' />{t('pools.types.persistent')}</ToggleButton>
          <ToggleButton value='apps' sx={{ textTransform: 'none', gap: 0.75 }}><i className='ri-apps-2-line' />{t('pools.types.apps')}</ToggleButton>
        </ToggleButtonGroup>
      )}
      {apps && !editing && <AppsNotice />}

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
        value={awaited ? '' : template}
        onChange={e => setPicked({ persistent: e.target.value, apps: e.target.value })}
        helperText={templateHelp}
        slotProps={{ input: { endAdornment: (
          <InputAdornment position='end' sx={{ mr: 5 }}>
            <Tooltip title={t('dialog.linkedCloneHelp')}><i className='ri-information-line' style={{ opacity: 0.6 }} /></Tooltip>
          </InputAdornment>
        ) } }}
      >
        {templates.map(x => <MenuItem key={`${x.connectionId}:${x.vmid}`} value={`${x.vmid}`}>{[x.name, x.version != null && t('templates.version', { version: x.version }), `#${x.vmid}`, x.node].filter(Boolean).join(' · ')}</MenuItem>)}
      </TextField>
      {/* In another tab, that what is typed here stays. */}
      {!editing && <Link component={NextLink} href='/automation/templates?tab=vdi' target='_blank' rel='noopener' variant='body2' sx={{ alignSelf: 'flex-start', mt: '4px !important' }}>{t('templates.prepare')}</Link>}

      <TextField
        size='small' fullWidth label={t(apps ? 'dialog.serverNames' : 'dialog.namePattern')} value={namePattern}
        onChange={e => setNamePattern(e.target.value)}
        slotProps={{ input: { endAdornment: (
          <InputAdornment position='end'>
            <Tooltip title={t(apps ? 'dialog.serverNamesHelp' : 'dialog.namePatternHelp')}><i className='ri-information-line' style={{ opacity: 0.6 }} /></Tooltip>
          </InputAdornment>
        ) } }}
      />

      {apps ? (
        <AppsPoolFields
          value={appsSettings} onChange={setAppsSettings} serversThere={pool ? pool.counts.total - pool.counts.deleting : 0}
          domains={domains} domainId={chosenDomain} onDomain={chooseDomain} domainFixed={accountFixed} loading={!options}
        />
      ) : (
        <>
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
        </>
      )}

      <TextField
        select size='small' fullWidth sx={SMALL_SELECT_SX} label={t('dialog.maxConcurrentPerNode')}
        value={cap} onChange={e => setCap(Number(e.target.value))}
      >
        {[1, 2, 3, 4].map(n => <MenuItem key={n} value={n}>{n}</MenuItem>)}
      </TextField>

      <Box>
        <FormControlLabel control={<Switch size='small' checked={enabled} onChange={e => setEnabled(e.target.checked)} />} label={t('dialog.enabled')} />
        {old && <Alert severity='warning' sx={{ mt: 1 }}>{t('pools.toPrepareHelp')}</Alert>}
        {!old && !apps && (
          <>
            <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{t(linux ? 'dialog.linuxTemplateHelp' : 'dialog.rdpLicenceHelp')}</Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{t('dialog.rdpPrepareHelp')}</Typography>
            {linux && <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{t('dialog.linuxAccountHelp')}</Typography>}
          </>
        )}
      </Box>

      {!apps && !old && !linux && (
        <Box>
          <Typography id={accountId} variant='body2' sx={{ color: 'text.secondary' }}>{t('dialog.accountTitle')}</Typography>
          {accountFixed && <Typography id={accountFixedId} variant='body2' sx={{ mt: 1 }}>{t('dialog.accountFixed')}</Typography>}
          <RadioGroup
            aria-labelledby={accountId} aria-describedby={accountFixed ? accountFixedId : undefined}
            value={domainId ? 'domain' : 'automatic'} onChange={(_e, v) => chooseDomain(v === 'domain' ? domains[0].id : null)}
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
              value={domainId} onChange={e => chooseDomain(e.target.value)} helperText={t('dialog.domainNetworksHelp')}
            >
              {domains.map(d => <MenuItem key={d.id} value={d.id}>{d.name}</MenuItem>)}
            </TextField>
          )}
        </Box>
      )}

      {!old && (
        <TextField
          size='small' label={t(apps ? 'dialog.serverNetworks' : 'dialog.desktopNetworks')} value={networksText} onChange={e => setTypedNetworks(e.target.value)}
          error={tooManyNetworks} helperText={networksHelp} placeholder={(tooManyToPropose ? proposable.slice(0, 3) : proposable).join('\n')}
          multiline minRows={2} maxRows={5} fullWidth slotProps={{ htmlInput: { spellCheck: false } }}
        />
      )}
    </Stack>
  )

  return (
    <Dialog open={open} onClose={onClose} maxWidth={old ? 'sm' : 'md'} fullWidth>
      <DialogTitle>{editing ? t('dialog.editTitle', { name: pool!.name }) : t('dialog.createTitle')}</DialogTitle>
      {old ? <DialogContent sx={{ pt: '20px !important' }}>{refusal}{general}</DialogContent> : (
        // One height for all the parts: the window does not move from one to the other.
        <DialogContent dividers sx={{ p: 0, display: 'flex', flexDirection: narrow ? 'column' : 'row', height: 640, overflow: 'hidden' }}>
          <Tabs
            orientation={narrow ? 'horizontal' : 'vertical'} variant='scrollable' value={part} onChange={(_e, v: Part) => setPart(v)} aria-label={t('dialog.tabs.label')}
            slotProps={{ indicator: { sx: narrow ? {} : { display: 'none' } } }}
            sx={{ flexShrink: 0, width: narrow ? 'auto' : 250, ...(narrow ? { borderBottom: 1 } : { borderRight: 1, p: 1.25 }), borderColor: 'divider' }}
          >
            {(Object.keys(PARTS) as Part[]).map(p => (
              <Tab
                key={p} value={p} id={`${partsId}-${p}`} aria-controls={`${partsId}-panel`} iconPosition='start' icon={<i className={PARTS[p]} style={{ fontSize: 18 }} />}
                sx={{ justifyContent: 'flex-start', textAlign: 'left', textTransform: 'none', gap: 1, maxWidth: 'none', minHeight: 60, ...(!narrow && { px: 1.5, borderRadius: 1, '&.Mui-selected': { bgcolor: theme => alpha(theme.palette.primary.main, 0.12) } }) }}
                label={(
                  <Box sx={{ minWidth: 0, flex: 1 }}>
                    <Typography variant='body2' sx={{ fontWeight: 600 }}>{t(`dialog.tabs.${p}`)}</Typography>
                    <Typography variant='caption' noWrap sx={{ display: 'block', color: 'text.secondary' }}>{summaries[p]}</Typography>
                  </Box>
                )}
              />
            ))}
          </Tabs>
          <Box key={part} role='tabpanel' id={`${partsId}-panel`} aria-labelledby={`${partsId}-${part}`} sx={{ flex: 1, minWidth: 0, minHeight: 0, overflowY: 'auto', p: 3 }}>
            {refusal}
            {part === 'general' && general}
            {part === 'sessions' && <SessionRulesFields type={type} value={rules[type]} onChange={next => setRules(r => ({ ...r, [type]: next }))} />}
            {part === 'security' && <SecurityRulesFields type={type} linux={options || apps ? linux : null} value={security} onChange={setSecurity} />}
          </Box>
        </DialogContent>
      )}
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' disabled={!valid || saving} onClick={submit}>{t('common.save')}</Button>
      </DialogActions>
    </Dialog>
  )
}
