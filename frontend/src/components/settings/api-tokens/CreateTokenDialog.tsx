'use client'

import { useEffect, useId, useState } from 'react'

import {
  Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel,
  IconButton, MenuItem,
  Stack, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from '@mui/material'
import { useTheme } from '@mui/material/styles'
import { useTranslations } from 'next-intl'

import {
  SCOPE_DOMAINS, accessLevelOf, scopesOfDomain, selectedRights, withRights, type AccessLevel, type ScopeDomain,
} from './scopeDomains'
import TokenSecretReveal from './TokenSecretReveal'
import { tooltipSlotProps } from '@/components/settings/ha/tooltipSlotProps'
import NumericTextField from '@/components/ui/NumericTextField'
import { ALL_SCOPE_IDS, DESTRUCTIVE_SCOPE_IDS, FLEET_SCOPE_IDS, isCreatorCheckedScope, isWriteScope } from '@/lib/api-tokens/scopes'
import { sortTenantsProviderFirst } from '@/lib/storage/tenantFacets'

/** The service account a token is minted for (issue #1404): its tenant is fixed. */
export type TokenServiceAccount = { id: string; name: string; tenantId: string; tenantName: string }

type Props = {
  open: boolean
  onClose: () => void
  onCreated: () => void
  /** Mint for this service account: its tenant, its route, only the scopes it holds. */
  serviceAccount?: TokenServiceAccount
}

type TenantOption = { id: string; name: string }
type ConnectionOption = { id: string; tenantId: string; name: string }

/**
 * Fix round 3, finding 1: the tenant-change effect (below) already clears
 * `connectionIds` synchronously, so no UI sequence has ever been shown to
 * submit a stale id (React flushes the effect before the next user event
 * can fire Create). This filter is the structural backstop anyway: the
 * invariant "only ids visible for the currently selected tenant are ever
 * submitted" then holds regardless of *how* `connectionIds` state was
 * populated, rather than depending on effect timing staying correct.
 * Exported for a focused unit test (CreateTokenDialog.test.tsx).
 */
export function filterToVisibleConnectionIds(selectedIds: string[], visible: ConnectionOption[]): string[] {
  const visibleIds = new Set(visible.map(c => c.id))
  return selectedIds.filter(id => visibleIds.has(id))
}

// Spec values: a write token gets its own per-minute bucket (60 by default),
// and checking a write scope preselects a 90-day expiry.
const DEFAULT_WRITE_RATE_LIMIT = 60
const WRITE_TOKEN_EXPIRATION = '90'

// Answer of the grantable-scopes check for one (tenant, perimeter) key; a
// null list means the check failed.
type GrantableResult = { key: string; list: string[] | null }

const EXPIRATION_CHOICES = [
  { value: 'none', labelKey: 'expirationNone', days: null as number | null },
  { value: '30', labelKey: 'expiration30', days: 30 },
  { value: '90', labelKey: 'expiration90', days: 90 },
  { value: '365', labelKey: 'expiration365', days: 365 },
  { value: 'custom', labelKey: 'expirationCustom', days: null as number | null },
]

// Best-effort JSON fetch used only for the tenant/connection/vDC plumbing
// below: never throws, flat { ok, value } shape (tsconfig strict:false has
// no reliable discriminated-union narrowing).
async function fetchJsonArray(url: string): Promise<{ ok: boolean; value: any[] }> {
  try {
    const res = await fetch(url)
    if (!res.ok) return { ok: false, value: [] }
    const json = await res.json()
    return Array.isArray(json?.data) ? { ok: true, value: json.data } : { ok: false, value: [] }
  } catch {
    return { ok: false, value: [] }
  }
}

export default function CreateTokenDialog({ open, onClose, onCreated, serviceAccount }: Props) {
  const t = useTranslations('settings.apiTokens')
  // A PVE connection is shown with the Proxmox mark, the same convention the
  // rest of the app uses (MigrateVmDialog's target-cluster selector). The
  // logo is a bitmap-less SVG in two variants, so it needs the palette mode.
  const isDark = useTheme().palette.mode === 'dark'
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [expiration, setExpiration] = useState('none')
  const [customDays, setCustomDays] = useState('180')
  const [scopes, setScopes] = useState<string[]>([])
  // Once the user picked an expiry, checking a write scope leaves it alone.
  const [expirationTouched, setExpirationTouched] = useState(false)
  const [writeRateLimit, setWriteRateLimit] = useState(DEFAULT_WRITE_RATE_LIMIT)
  const [grantableResult, setGrantableResult] = useState<GrantableResult | null>(null)
  // Fallback free-text field, used only when the tenant selector could not
  // load (degrade to the pre-fix behaviour: ambient tenant, hand-typed ids).
  const [connectionsText, setConnectionsText] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [secret, setSecret] = useState('')

  // Tenant + connection plumbing (fix round 1, finding 1). A missing
  // tenantId on the request defaults to the ambient tenant server-side,
  // which for a provider admin is the fleet-wide "default" tenant — the
  // dropdown makes the scope explicit and lets it be narrowed. Everything
  // here degrades independently and never blocks token creation.
  const [tenants, setTenants] = useState<TenantOption[]>([])
  const [tenantsAvailable, setTenantsAvailable] = useState(false)
  const [tenantId, setTenantId] = useState('')
  const [connectionOptions, setConnectionOptions] = useState<ConnectionOption[]>([])
  const [connectionsAvailable, setConnectionsAvailable] = useState(false)
  const [connectionIds, setConnectionIds] = useState<string[]>([])

  useEffect(() => {
    if (!open) return
    let active = true

    void (async () => {
      const [tenantsRes, connectionsRes] = await Promise.all([
        fetchJsonArray('/api/v1/tenants'),
        fetchJsonArray('/api/v1/admin/connections?type=pve'),
      ])
      if (!active) return

      setConnectionOptions(connectionsRes.value)
      setConnectionsAvailable(connectionsRes.ok)

      if (!tenantsRes.ok) {
        setTenants([])
        setTenantsAvailable(false)
        return
      }

      // Every enabled tenant can hold a token, a tenant that only has vDCs
      // included (#1404): its token reaches those vDCs, it simply has no
      // connection of its own to be restricted to.
      // A service account token lives in the account's tenant, nowhere else.
      const enabled = serviceAccount
        ? [{ id: serviceAccount.tenantId, name: serviceAccount.tenantName }]
        : tenantsRes.value.filter((tenant: any) => tenant?.enabled)
      const sorted = sortTenantsProviderFirst(enabled)

      setTenants(sorted)
      setTenantsAvailable(true)
      setTenantId(prev => (prev && sorted.some(tn => tn.id === prev) ? prev : sorted[0]?.id || ''))
    })()

    return () => {
      active = false
    }
  }, [open, serviceAccount])

  // Changing the tenant clears the connection selection: a selection carried
  // over from another tenant would be rejected or, worse, silently scope
  // the token against the wrong tenant's connections.
  useEffect(() => {
    setConnectionIds([])
  }, [tenantId])

  function reset() {
    setName('')
    setDescription('')
    setExpiration('none')
    setCustomDays('180')
    setScopes([])
    setExpirationTouched(false)
    setWriteRateLimit(DEFAULT_WRITE_RATE_LIMIT)
    setGrantableResult(null)
    setConnectionsText('')
    setConnectionIds([])
    setTenantId('')
    setError('')
    setSecret('')
  }

  function expiresInDays(): number | null {
    if (expiration === 'custom') {
      const parsed = Number(customDays)
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null
    }
    return EXPIRATION_CHOICES.find(c => c.value === expiration)?.days ?? null
  }

  // The multi-select is filtered by the selected tenant (visibleConnections
  // below), so it is only meaningful once BOTH fetches succeeded: showing it
  // with an unset tenantId (tenants unavailable) would list zero
  // connections and be as much of a dead end as the bug this fixes.
  // handleCreate must read the same boolean the render uses, or the two can
  // disagree about which value (connectionIds vs connectionsText) is live.
  const connectionSelectorAvailable = tenantsAvailable && connectionsAvailable
  const visibleConnections = connectionOptions.filter(c => c.tenantId === tenantId)

  // The perimeter the token would get, shared by the grantable check and the
  // creation request so both always judge the same connections.
  const resolvedConnectionIds = connectionSelectorAvailable
    ? filterToVisibleConnectionIds(connectionIds, visibleConnections)
    : connectionsText
        .split(',')
        .map(c => c.trim())
        .filter(Boolean)
  const perimeterKey = resolvedConnectionIds.join(',')
  const grantableTenantId = tenantsAvailable ? tenantId : ''
  const grantableKey = `${grantableTenantId}|${perimeterKey}`

  // Which write scopes the caller may hand out for this tenant and perimeter
  // (the creation route runs the same check). Asked again on every change of
  // either; a scope that stops being grantable is unchecked rather than left
  // checked behind a disabled box.
  useEffect(() => {
    if (!open) return
    let active = true

    void (async () => {
      const params = new URLSearchParams()
      if (serviceAccount) params.set('serviceAccountId', serviceAccount.id)
      else if (grantableTenantId) params.set('tenantId', grantableTenantId)
      if (perimeterKey) params.set('connectionIds', perimeterKey)
      const query = params.toString()
      let list: string[] | null = null
      try {
        const res = await fetch(`/api/v1/settings/api-tokens/grantable-scopes${query ? `?${query}` : ''}`)
        const json = res.ok ? await res.json() : null
        if (Array.isArray(json?.data?.grantable)) list = json.data.grantable
      } catch {
        // Network failure: list stays null, the write scopes stay disabled.
      }
      if (!active) return
      // A perimeter never carries a fleet-wide scope, whatever the answer says.
      const allowed = (list ?? []).filter(scope => !perimeterKey || !FLEET_SCOPE_IDS.includes(scope))
      setGrantableResult({ key: grantableKey, list })
      setScopes(prev => prev.filter(scope => !(serviceAccount || isCreatorCheckedScope(scope)) || allowed.includes(scope)))
    })()

    return () => {
      active = false
    }
  }, [open, grantableKey, grantableTenantId, perimeterKey, serviceAccount])

  // Loading (no answer yet for the current key) and failure both keep every
  // write scope disabled: the UI fails closed, the creation route stays the
  // judge either way.
  function writeScopeBlocker(scope: string): string {
    if (perimeterKey && FLEET_SCOPE_IDS.includes(scope)) return t('dialog.fleetOnlyScope')
    if (grantableResult?.key !== grantableKey) return t('dialog.scopesLoading')
    if (!grantableResult.list) return t('dialog.grantableError')
    return grantableResult.list.includes(scope) ? '' : t('dialog.scopeNotGrantable')
  }

  // Read on a domain whose read scope reads administration data (users,
  // roles, tenants, provider settings): the creator must hold it, like a
  // write scope. Every other read scope is always grantable.
  function domainReadBlocker(domain: ScopeDomain): string {
    // A service account must hold every scope of its token, reads included.
    return serviceAccount || isCreatorCheckedScope(domain.read) ? writeScopeBlocker(domain.read) : ''
  }

  // Write on a whole domain: unavailable on a read only domain, while the
  // grantable answer is pending or failed, and when none of its write
  // scopes is grantable.
  function domainWriteBlocker(domain: ScopeDomain): string {
    if (domain.write.length === 0) return t('dialog.readOnlyDomain')
    if (perimeterKey && domain.write.every(scope => FLEET_SCOPE_IDS.includes(scope))) return t('dialog.fleetOnlyScope')
    if (grantableResult?.key !== grantableKey) return t('dialog.scopesLoading')
    const { list } = grantableResult
    if (!list) return t('dialog.grantableError')
    return domain.write.some(scope => list.includes(scope)) ? '' : t('dialog.domainNotGrantable')
  }

  const grantable = (scope: string) => !writeScopeBlocker(scope)

  // Going back to Read or None later does not revert the expiry.
  function setDomainRights(domain: ScopeDomain, rights: string[]) {
    setScopes(withRights(domain, scopes, rights, grantable, !domainReadBlocker(domain)))
    if (rights.length > 0 && !expirationTouched) setExpiration(WRITE_TOKEN_EXPIRATION)
  }

  // Write grants every write right of the domain the creator may grant;
  // Write is disabled when there is none, so the row never carries zero.
  function setDomainLevel(domain: ScopeDomain, level: AccessLevel) {
    if (level === 'none') {
      const own = scopesOfDomain(domain)
      setScopes(scopes.filter(scope => !own.includes(scope)))
    } else {
      setDomainRights(domain, level === 'write' ? domain.write.filter(grantable) : [])
    }
  }

  // Unselecting the last right leaves the row on Read, or None when Read is not grantable.
  function toggleRight(domain: ScopeDomain, scope: string) {
    const selected = selectedRights(domain, scopes)
    setDomainRights(domain, domain.write.filter(right => (right === scope) !== selected.includes(right)))
  }

  const hasWriteScope = scopes.some(isWriteScope)
  // A scope the creator must hold (any write scope, an admin read scope)
  // checked against an answer that is not (yet) a success for the current
  // tenant and perimeter: the request would likely be refused.
  const writeCheckPending = scopes.some(scope => serviceAccount || isCreatorCheckedScope(scope)) && (grantableResult?.key !== grantableKey || !grantableResult.list)

  async function handleCreate() {
    setSaving(true)
    setError('')
    try {
      const res = await fetch(serviceAccount ? `/api/v1/service-accounts/${serviceAccount.id}/tokens` : '/api/v1/settings/api-tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name,
          description: description || undefined,
          // Canonical order, whatever the order rows were picked in.
          scopes: ALL_SCOPE_IDS.filter(scope => scopes.includes(scope)),
          connectionIds: resolvedConnectionIds.length ? resolvedConnectionIds : null,
          expiresInDays: expiresInDays(),
          // Only a write token has a write bucket; the server default
          // applies otherwise.
          ...(hasWriteScope ? { writeRateLimitPerMin: writeRateLimit } : {}),
          ...(!serviceAccount && tenantsAvailable && tenantId ? { tenantId } : {}),
        }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json?.error || t('createError'))
      // ONE-TIME reveal: keep it in local state only, never re-fetchable.
      setSecret(json.data.secret)
      onCreated()
    } catch (e: any) {
      setError(e?.message || t('createError'))
    } finally {
      setSaving(false)
    }
  }

  function handleClose() {
    reset()
    onClose()
  }

  const formTitle = serviceAccount ? t('dialog.titleForAccount', { name: serviceAccount.name }) : t('dialog.title')

  return (
    <Dialog open={open} onClose={secret ? undefined : handleClose} fullWidth maxWidth='sm'>
      <DialogTitle>
        {secret ? t('reveal.title') : formTitle}
      </DialogTitle>
      <DialogContent>
        {secret ? (
          <TokenSecretReveal secret={secret} />
        ) : (
          <Stack spacing={2} sx={{ mt: 1 }}>
            {error && <Alert severity='error'>{error}</Alert>}
            <TextField label={t('dialog.name')} value={name} onChange={e => setName(e.target.value)} fullWidth required />
            <TextField label={t('dialog.description')} value={description} onChange={e => setDescription(e.target.value)} fullWidth />
            <TextField
              select
              label={t('dialog.expiration')}
              value={expiration}
              onChange={e => {
                setExpiration(e.target.value)
                setExpirationTouched(true)
              }}
              fullWidth
            >
              {EXPIRATION_CHOICES.map(choice => (
                <MenuItem key={choice.value} value={choice.value}>{t(`dialog.${choice.labelKey}`)}</MenuItem>
              ))}
            </TextField>
            {expiration === 'custom' && (
              <TextField label={t('dialog.customDays')} type='number' value={customDays} onChange={e => setCustomDays(e.target.value)} fullWidth />
            )}
            <Box>
              <Typography variant='subtitle2' sx={{ mb: 1, color: 'text.primary' }}>{t('dialog.scopes')}</Typography>
              <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1 }}>
                {SCOPE_DOMAINS.map(domain => (
                  <ScopeDomainRow
                    key={domain.id}
                    domain={domain}
                    label={t(`dialog.domains.${domain.id}`)}
                    level={accessLevelOf(domain, scopes)}
                    rights={selectedRights(domain, scopes)}
                    readBlocker={domainReadBlocker(domain)}
                    writeBlocker={domainWriteBlocker(domain)}
                    rightBlocker={writeScopeBlocker}
                    onLevel={level => setDomainLevel(domain, level)}
                    onToggleRight={scope => toggleRight(domain, scope)}
                  />
                ))}
              </Box>
              {hasWriteScope && (
                <NumericTextField
                  label={t('dialog.writeRateLimit')}
                  helperText={t('dialog.writeRateLimitHelp')}
                  value={writeRateLimit}
                  onChange={setWriteRateLimit}
                  fallback={DEFAULT_WRITE_RATE_LIMIT}
                  min={1}
                  fullWidth
                  sx={{ mt: 2 }}
                />
              )}
            </Box>
            {tenantsAvailable && (
              <TextField select label={t('dialog.tenant')} value={tenantId} onChange={e => setTenantId(e.target.value)} fullWidth disabled={!!serviceAccount}>
                {tenants.map(tenant => (
                  <MenuItem key={tenant.id} value={tenant.id}>
                    <Stack direction='row' sx={{ alignItems: 'center' }} spacing={1}>
                      <i className='ri-building-line' />
                      <Typography variant='body2'>{tenant.name}</Typography>
                    </Stack>
                  </MenuItem>
                ))}
              </TextField>
            )}
            {connectionSelectorAvailable ? (
              <TextField
                select
                label={t('dialog.connections')}
                helperText={t(visibleConnections.length ? 'dialog.connectionsAll' : 'dialog.connectionsNone')}
                disabled={visibleConnections.length === 0}
                value={connectionIds}
                onChange={e => {
                  const raw = e.target.value
                  setConnectionIds(typeof raw === 'string' ? raw.split(',').filter(Boolean) : raw)
                }}
                fullWidth
                slotProps={{
                  select: {
                    multiple: true,
                    renderValue: (selected: unknown) =>
                      (selected as string[])
                        .map(id => visibleConnections.find(c => c.id === id)?.name || id)
                        .join(', '),
                  },
                }}
              >
                {visibleConnections.map(conn => (
                  <MenuItem key={conn.id} value={conn.id}>
                    <Checkbox checked={connectionIds.includes(conn.id)} size='small' />
                    <Stack direction='row' sx={{ alignItems: 'center' }} spacing={1}>
                      <img
                        src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'}
                        alt=''
                        width={14}
                        height={14}
                        style={{ opacity: 0.8, flexShrink: 0 }}
                      />
                      <Typography variant='body2'>{conn.name}</Typography>
                    </Stack>
                  </MenuItem>
                ))}
              </TextField>
            ) : (
              // Fix round 2, finding 1: this must render whenever the
              // connections fetch itself failed, even if tenants loaded
              // fine (handleCreate reads connectionSelectorAvailable, the
              // same boolean, to decide which value to send). It also
              // covers the mirror case -- tenants unavailable but
              // connections available -- where the multi-select would
              // otherwise show zero options because no tenant is selected.
              <TextField
                label={t('dialog.connections')}
                helperText={t('dialog.connectionsAll')}
                value={connectionsText}
                onChange={e => setConnectionsText(e.target.value)}
                fullWidth
              />
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        {secret ? (
          <Button variant='contained' onClick={handleClose}>{t('reveal.done')}</Button>
        ) : (
          <>
            <Button onClick={handleClose}>{t('dialog.cancel')}</Button>
            <Button
              variant='contained'
              disabled={saving || !name.trim() || scopes.length === 0 || writeCheckPending}
              onClick={handleCreate}
            >
              {t('dialog.create')}
            </Button>
          </>
        )}
      </DialogActions>
    </Dialog>
  )
}

type ScopeDomainRowProps = {
  domain: ScopeDomain
  label: string
  level: AccessLevel
  /** The write rights selected on this domain. */
  rights: string[]
  readBlocker: string
  writeBlocker: string
  rightBlocker: (scope: string) => string
  onLevel: (level: AccessLevel) => void
  onToggleRight: (scope: string) => void
}

// One domain on one line (icon, label, None | Read | Write). The raw scope
// ids sit in the label tooltip, to match the API reference. The write rights
// stay folded: a button opens them as checkboxes (issue #1637), and a count
// tells a partial choice while they are folded.
function ScopeDomainRow({
  domain, label, level, rights, readBlocker, writeBlocker, rightBlocker, onLevel, onToggleRight,
}: Readonly<ScopeDomainRowProps>) {
  const t = useTranslations('settings.apiTokens')
  const [open, setOpen] = useState(false)
  const labelId = `api-token-domain-${domain.id}`
  const rightsId = useId()
  const splittable = domain.write.length > 1
  const partial = rights.length > 0 && rights.length < domain.write.length

  return (
    <Box
      data-domain={domain.id}
      sx={{ px: 3, py: 1, '&:not(:last-of-type)': { borderBottom: 1, borderColor: 'divider' } }}
    >
      <Stack direction='row' spacing={2.5} sx={{ alignItems: 'center', minHeight: 32 }}>
        <Box component='i' className={domain.icon} sx={{ fontSize: 18, color: 'text.secondary', flexShrink: 0 }} />
        <Tooltip title={<ScopeIdsTitle domain={domain} />} placement='top-start' slotProps={tooltipSlotProps}>
          <Typography id={labelId} variant='body2' noWrap sx={{ flex: 1, minWidth: 0, color: 'text.primary' }}>
            {label}
          </Typography>
        </Tooltip>
        {partial && (
          <Typography variant='caption' sx={{ color: 'text.secondary', flexShrink: 0 }}>
            {t('dialog.rightsCount', { count: rights.length, total: domain.write.length })}
          </Typography>
        )}
        {splittable && (
          <Tooltip title={t('dialog.pickRights')} slotProps={tooltipSlotProps}>
            <IconButton
              size='small'
              color={open ? 'primary' : 'default'}
              aria-label={t('dialog.pickRightsOf', { domain: label })}
              aria-expanded={open}
              aria-controls={open ? rightsId : undefined}
              onClick={() => setOpen(prev => !prev)}
              sx={{ flexShrink: 0 }}
            >
              <i className='ri-equalizer-line' style={{ fontSize: 16 }} />
            </IconButton>
          </Tooltip>
        )}
        <ToggleButtonGroup
          exclusive
          size='small'
          value={level}
          aria-labelledby={labelId}
          // A click on the selected button sends null: the row keeps its level.
          onChange={(_e, value: AccessLevel | null) => value && onLevel(value)}
          sx={{ flexShrink: 0, '& .MuiToggleButton-root': { typography: 'body2', py: 1, px: 3, textTransform: 'none' } }}
        >
          <ToggleButton value='none'>{t('dialog.access.none')}</ToggleButton>
          <Tooltip title={readBlocker} slotProps={tooltipSlotProps}>
            <Box component='span' sx={{ display: 'inline-flex' }}>
              <ToggleButton value='read' color='primary' disabled={!!readBlocker}>{t('dialog.access.read')}</ToggleButton>
            </Box>
          </Tooltip>
          {/* The span carries the tooltip: a disabled button fires no pointer events. */}
          <Tooltip title={writeBlocker} slotProps={tooltipSlotProps}>
            <Box component='span' sx={{ display: 'inline-flex' }}>
              <ToggleButton value='write' color='warning' disabled={!!writeBlocker}>{t('dialog.access.write')}</ToggleButton>
            </Box>
          </Tooltip>
        </ToggleButtonGroup>
      </Stack>
      {splittable && open && (
        <Box
          id={rightsId}
          role='group'
          aria-label={t('dialog.rightsOf', { domain: label })}
          sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', columnGap: 2, pl: 7, pt: 0.5 }}
        >
          {domain.write.map(scope => {
            const blocker = rightBlocker(scope)
            const [area, right] = scope.split(':')
            return (
              <Tooltip key={scope} describeChild title={<RightTitle scope={scope} blocker={blocker} />} placement='top-start' slotProps={tooltipSlotProps}>
                <FormControlLabel
                  disabled={!!blocker}
                  control={<Checkbox size='small' checked={rights.includes(scope)} onChange={() => onToggleRight(scope)} />}
                  label={t(`dialog.rights.${area}.${right}`)}
                  slotProps={{ typography: { variant: 'body2' } }}
                  // The theme colours the label itself, so the red of a destructive right has to target it.
                  sx={{
                    mr: 0,
                    ...(DESTRUCTIVE_SCOPE_IDS.includes(scope) && !blocker ? { '&& .MuiFormControlLabel-label': { color: 'error.main' } } : {}),
                  }}
                />
              </Tooltip>
            )
          })}
        </Box>
      )}
    </Box>
  )
}

function RightTitle({ scope, blocker }: Readonly<{ scope: string; blocker: string }>) {
  return (
    <Box component='span' sx={{ display: 'block', typography: 'caption' }}>
      <Box component='span' sx={{ display: 'block', fontFamily: 'monospace' }}>{scope}</Box>
      {blocker && <Box component='span' sx={{ display: 'block' }}>{blocker}</Box>}
    </Box>
  )
}

function ScopeIdsTitle({ domain }: { domain: ScopeDomain }) {
  const t = useTranslations('settings.apiTokens')
  return (
    <Box component='span' sx={{ display: 'block', typography: 'caption' }}>
      <Box component='span' sx={{ display: 'block' }}>
        {t('dialog.access.read')}: <Box component='span' sx={{ fontFamily: 'monospace' }}>{domain.read}</Box>
      </Box>
      {domain.write.length > 0 && (
        <Box component='span' sx={{ display: 'block' }}>
          {t('dialog.access.write')}: <Box component='span' sx={{ fontFamily: 'monospace' }}>{[...(domain.whole ? [domain.whole] : []), ...domain.write].join(', ')}</Box>
        </Box>
      )}
    </Box>
  )
}
