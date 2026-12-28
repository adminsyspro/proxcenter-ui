'use client'

// The rights of a token, one row per domain: shared by the creation of a token
// and the change of its rights, so both read and behave the same.
import { useId, useState } from 'react'

import {
  Box, Checkbox, FormControlLabel, FormHelperText, IconButton, Stack, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'

import {
  SCOPE_DOMAINS, accessLevelOf, scopesOfDomain, selectedRights, withRights, type AccessLevel, type ScopeDomain,
} from './scopeDomains'
import { tooltipSlotProps } from '@/components/settings/ha/tooltipSlotProps'
import { DESTRUCTIVE_SCOPE_IDS, FLEET_SCOPE_IDS, isCreatorCheckedScope } from '@/lib/api-tokens/scopes'
import { opensATool } from '@/lib/mcp/toolScopes'

type Props = {
  scopes: string[]
  /** Why a scope cannot be granted, or '' when it can. */
  blockerOf: (scope: string) => string
  /** Whether plain read scopes can be blocked too; they are always grantable otherwise. */
  checksReads: boolean
  /** The new selection, and whether the change puts write rights on a domain. */
  onChange: (scopes: string[], grantsWrite: boolean) => void
}

export default function ScopePicker({ scopes, blockerOf, checksReads, onChange }: Readonly<Props>) {
  const t = useTranslations('settings.apiTokens')
  const grantable = (scope: string) => !blockerOf(scope)

  // Read on a domain whose read scope reads administration data (users,
  // roles, tenants, provider settings): the creator must hold it, like a
  // write scope. Every other read scope is always grantable.
  function readBlocker(domain: ScopeDomain): string {
    return checksReads || isCreatorCheckedScope(domain.read) ? blockerOf(domain.read) : ''
  }

  // Write on a whole domain: unavailable on a read only domain, while the
  // grantable answer is pending or failed, and when none of its write
  // scopes is grantable. A fleet scope is blocked for its own reason: the
  // others, if any, speak for the domain.
  function writeBlocker(domain: ScopeDomain): string {
    if (domain.write.length === 0) return t('dialog.readOnlyDomain')
    if (domain.write.some(grantable)) return ''
    const speaking = domain.write.find(scope => !FLEET_SCOPE_IDS.includes(scope)) ?? domain.write[0]
    const blocker = blockerOf(speaking)
    return blocker === t('dialog.scopeNotGrantable') ? t('dialog.domainNotGrantable') : blocker
  }

  function setRights(domain: ScopeDomain, rights: string[]) {
    onChange(withRights(domain, scopes, rights, grantable, !readBlocker(domain)), rights.length > 0)
  }

  // Write grants every write right of the domain the creator may grant;
  // Write is disabled when there is none, so the row never carries zero.
  function setLevel(domain: ScopeDomain, level: AccessLevel) {
    if (level === 'none') {
      const own = scopesOfDomain(domain)
      onChange(scopes.filter(scope => !own.includes(scope)), false)
    } else {
      setRights(domain, level === 'write' ? domain.write.filter(grantable) : [])
    }
  }

  // Unselecting the last right leaves the row on Read, or None when Read is not grantable.
  function toggleRight(domain: ScopeDomain, scope: string) {
    const selected = selectedRights(domain, scopes)
    setRights(domain, domain.write.filter(right => (right === scope) !== selected.includes(right)))
  }

  return (
    <>
      <Typography variant='subtitle2' sx={{ mb: 1, color: 'text.primary' }}>{t('dialog.scopes')}</Typography>
      <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1 }}>
        {SCOPE_DOMAINS.map(domain => (
          <ScopeDomainRow
            key={domain.id}
            domain={domain}
            label={t(`dialog.domains.${domain.id}`)}
            level={accessLevelOf(domain, scopes)}
            rights={selectedRights(domain, scopes)}
            readBlocker={readBlocker(domain)}
            writeBlocker={writeBlocker(domain)}
            rightBlocker={blockerOf}
            onLevel={level => setLevel(domain, level)}
            onToggleRight={scope => toggleRight(domain, scope)}
          />
        ))}
      </Box>
      {scopes.includes('mcp:use') && !opensATool(scopes) && (
        <FormHelperText role='status' sx={{ mx: 1.75, mb: 1, color: 'warning.main' }}>
          {t('dialog.mcpNoTool', { vms: t('dialog.domains.vms'), nodes: t('dialog.domains.nodes'), read: t('dialog.access.read') })}
        </FormHelperText>
      )}
    </>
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

function ScopeIdsTitle({ domain }: Readonly<{ domain: ScopeDomain }>) {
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
