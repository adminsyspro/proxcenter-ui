'use client'

import { useTranslations } from 'next-intl'
import { Box, FormControlLabel, MenuItem, Stack, Switch, TextField } from '@mui/material'

import { NEW_POOL_RULES, POWER_POLICIES, RULE_CHOICES, type PowerPolicy } from '@/lib/vdi/poolRules'

import { SMALL_SELECT_SX, type VdiPoolRow, type VdiPoolType } from './types'

/** Minutes everywhere: null is never, 0 at once. */
export interface SessionRules {
  idleMinutes: number | null
  signOutMinutes: number | null
  /** Of applications. */
  appsSignOutMinutes: number | null
  /** Of desktops, and so is the next one. */
  powerPolicy: PowerPolicy
  allowRestart: boolean
}

type Translate = (key: string, values?: Record<string, number>) => string

/** Those of `pool`, or of a new one. What the other type has is never shown nor sent. */
export function rulesOf(type: VdiPoolType, pool?: VdiPoolRow | null): SessionRules {
  const all = { ...NEW_POOL_RULES.apps, ...NEW_POOL_RULES.persistent, ...NEW_POOL_RULES[type] }
  const { idleMinutes = all.idleMinutes, signOutMinutes = all.signOutMinutes, appsSignOutMinutes = all.appsSignOutMinutes, powerPolicy = all.powerPolicy, allowRestart = all.allowRestart } = pool ?? {}
  return { idleMinutes, signOutMinutes, appsSignOutMinutes, powerPolicy, allowRestart }
}

/** What the API takes for this type of pool. */
export function rulesBody(type: VdiPoolType, { idleMinutes, signOutMinutes, appsSignOutMinutes, powerPolicy, allowRestart }: SessionRules): Partial<SessionRules> {
  return type === 'apps' ? { idleMinutes, signOutMinutes, appsSignOutMinutes } : { idleMinutes, signOutMinutes, powerPolicy, allowRestart }
}

/** A delay in words, those of `keys` in the messages: never, now, minutes, hours. */
export function delayText(t: Translate, keys: string, minutes: number | null): string {
  if (minutes === null) return t(`${keys}.never`)
  if (minutes === 0) return t(`${keys}.now`)
  return minutes % 60 === 0 ? t(`${keys}.hours`, { count: minutes / 60 }) : t(`${keys}.minutes`, { count: minutes })
}

interface Props {
  type: VdiPoolType
  value: SessionRules
  onChange: (value: SessionRules) => void
}

/** What becomes of the sessions of a pool, and of the power of its desktops. */
export default function SessionRulesFields({ type, value, onChange }: Props) {
  const t = useTranslations('vdi')

  const delay = (key: 'idleMinutes' | 'signOutMinutes' | 'appsSignOutMinutes', label: string, choices: readonly number[]) => {
    const now = value[key]
    // Another one may have been set through the API: it is kept.
    const offered = now === null || choices.includes(now) ? choices : [...choices, now].sort((a, b) => a - b)
    return (
      <TextField
        select size='small' fullWidth sx={SMALL_SELECT_SX} label={t(`dialog.rules.${label}`)}
        value={now === null ? 'never' : `${now}`} onChange={e => onChange({ ...value, [key]: e.target.value === 'never' ? null : Number(e.target.value) })}
      >
        {[null, ...offered].map(m => <MenuItem key={m ?? 'never'} value={m === null ? 'never' : `${m}`}>{delayText(t, 'dialog.rules', m)}</MenuItem>)}
      </TextField>
    )
  }

  return (
    <Stack spacing={2.5}>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' }, gap: 2 }}>
        {delay('idleMinutes', 'idle', RULE_CHOICES.idle)}
        {delay('signOutMinutes', 'signOut', RULE_CHOICES.signOut)}
      </Box>
      {type === 'apps' ? delay('appsSignOutMinutes', 'appsSignOut', RULE_CHOICES.appsSignOut) : (
        <>
          <TextField
            select size='small' fullWidth sx={SMALL_SELECT_SX} label={t('dialog.rules.power')}
            value={value.powerPolicy} onChange={e => onChange({ ...value, powerPolicy: e.target.value as PowerPolicy })}
          >
            {POWER_POLICIES.map(p => <MenuItem key={p} value={p}>{t(`dialog.rules.powerPolicies.${p}`)}</MenuItem>)}
          </TextField>
          <FormControlLabel
            control={<Switch size='small' checked={value.allowRestart} onChange={e => onChange({ ...value, allowRestart: e.target.checked })} />}
            label={t('dialog.rules.allowRestart')}
          />
        </>
      )}
    </Stack>
  )
}
