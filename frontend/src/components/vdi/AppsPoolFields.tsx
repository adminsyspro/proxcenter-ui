'use client'

import { useTranslations } from 'next-intl'
import { Alert, Box, MenuItem, TextField, Typography } from '@mui/material'

import { APPS_LIMITS } from '@/lib/vdi/appsPool'

import { signalSx } from './PortalFields'
import { SMALL_SELECT_SX } from './types'

export interface AppsSettings {
  serverCount: number
  sessionsPerServer: number
  licenseServer: string
}

export const NEW_APPS: AppsSettings = { serverCount: 1, sessionsPerServer: APPS_LIMITS.defaultSessions, licenseServer: '' }

/** The names the server takes (dnsName in lib/vdi/broker/schemas.ts). */
const DNS_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i

const within = (value: number, max: number) => value >= 1 && value <= max
const licenseServerValid = (value: string) => value.trim() === '' || DNS_NAME.test(value.trim())

export const appsSettingsValid = (s: AppsSettings) =>
  within(s.serverCount, APPS_LIMITS.servers) && within(s.sessionsPerServer, APPS_LIMITS.sessions) && licenseServerValid(s.licenseServer)

/** What cannot be seen on the screen, and has to be known before such a pool is made. */
export function AppsNotice() {
  const t = useTranslations('vdi')
  return (
    <Alert severity='info'>
      <Box component='ul' sx={{ m: 0, p: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        {(['licences', 'files', 'separation', 'updates'] as const).map(k => <Typography key={k} component='li' variant='body2'>{t(`dialog.appsNotice.${k}`)}</Typography>)}
      </Box>
    </Alert>
  )
}

interface Props {
  value: AppsSettings
  onChange: (value: AppsSettings) => void
  /** Those not on their way out. */
  serversThere: number
  domains: Array<{ id: string; name: string }>
  domainId: string | null
  onDomain: (id: string) => void
  /** The pool has servers: they are in their domain already. */
  domainFixed: boolean
  /** The domains offered are not read yet: nothing to say of them. */
  loading: boolean
}

/** What only a pool of applications has to set. */
export default function AppsPoolFields({ value, onChange, serversThere, domains, domainId, onDomain, domainFixed, loading }: Props) {
  const t = useTranslations('vdi')
  const number = (key: 'serverCount' | 'sessionsPerServer', max: number, help?: string | false) => {
    const wrong = !within(value[key], max)
    return (
      <TextField
        size='small' type='number' label={t(`dialog.${key}`)} value={value[key]} error={wrong}
        onChange={e => onChange({ ...value, [key]: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
        helperText={wrong ? t('dialog.range', { min: 1, max }) : help || undefined} slotProps={{ htmlInput: { min: 1, max } }}
      />
    )
  }
  const licenceWrong = !licenseServerValid(value.licenseServer)

  return (
    <>
      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 2 }}>
        {number('serverCount', APPS_LIMITS.servers, value.serverCount < serversThere && t('dialog.extraServersStay'))}
        {number('sessionsPerServer', APPS_LIMITS.sessions)}
      </Box>

      {!loading && domains.length === 0 ? (
        <Typography variant='body2' sx={signalSx('warning')}>{t('dialog.domainNeeded')}</Typography>
      ) : (
        <TextField
          select size='small' fullWidth disabled={domainFixed || loading} sx={SMALL_SELECT_SX} label={t('dialog.domain')}
          value={domainId ?? ''} onChange={e => onDomain(e.target.value)}
        >
          {domains.map(d => <MenuItem key={d.id} value={d.id}>{d.name}</MenuItem>)}
        </TextField>
      )}

      <TextField
        size='small' fullWidth label={t('dialog.licenseServer')} value={value.licenseServer} error={licenceWrong}
        onChange={e => onChange({ ...value, licenseServer: e.target.value })} helperText={licenceWrong ? t('dialog.licenseServerInvalid') : undefined}
        slotProps={{ htmlInput: { maxLength: 253, spellCheck: false } }}
      />
    </>
  )
}
