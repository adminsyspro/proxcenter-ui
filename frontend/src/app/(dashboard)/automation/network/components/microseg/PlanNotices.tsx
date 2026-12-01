'use client'

import type { ReactNode } from 'react'
import { Alert, Box, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import type { GuestMembership, GuestRef, MicrosegRunResult } from '@/lib/microseg/types'

import { guestName } from './planGroups'
import type { PolicyGuest } from './zoneModel'

type NoticeProps = { severity: 'error' | 'warning' | 'info' | 'success'; text: string; action?: ReactNode }

/** A notice on one line (cut with an ellipsis, shown in full as a tooltip). */
export function Notice({ severity, text, action }: NoticeProps) {
  return (
    <Alert severity={severity} action={action} sx={{ '& .MuiAlert-message': { minWidth: 0, overflow: 'hidden' } }}>
      <Tooltip title={text}>
        <Typography variant='body2' noWrap>{text}</Typography>
      </Tooltip>
    </Alert>
  )
}

const MAX_NAMES_SHOWN = 50

function guestList(guests: PolicyGuest[], refs: GuestRef[]): string {
  const names = refs.slice(0, MAX_NAMES_SHOWN).map(ref => guestName(guests, ref))
  return refs.length > MAX_NAMES_SHOWN ? `${names.join(', ')}, ...` : names.join(', ')
}

type Props = { result: MicrosegRunResult; guests: PolicyGuest[] }

/**
 * What the plan found around its steps: collisions block (an error), the rules
 * kept as they are, the guests it could not read and the ones in several zones
 * are warnings.
 */
export default function PlanNotices({ result, guests }: Props) {
  const t = useTranslations('microsegPilot.plan')
  const { collisions = [], foreign_rules: foreign = [], unread = [], ambiguous = [], stop_active: stopActive = false } = result
  if (!collisions.length && !foreign.length && !unread.length && !ambiguous.length && !stopActive) return null

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, mb: 2 }}>
      {stopActive && <Notice severity='warning' text={t('stopActivePlan')} />}
      {collisions.length > 0 && <Notice severity='error' text={t('collisions', { names: collisions.join(', ') })} />}
      {foreign.length > 0 && <Notice severity='warning' text={t('foreignRules', { names: foreign.join(', ') })} />}
      {unread.length > 0 && <Notice severity='warning' text={t('unread', { count: unread.length, names: guestList(guests, unread) })} />}
      {ambiguous.length > 0 && <Notice severity='warning' text={t('ambiguous', { count: ambiguous.length, names: guestList(guests, ambiguous) })} />}
    </Box>
  )
}

/** The names of the guests an assignment rule cannot judge yet (their OS type or addresses are not known), in name order. */
export function deferredNames(members: Iterable<GuestMembership>): string[] {
  const names: string[] = []
  for (const m of members) if (m.state === 'deferred') names.push(m.name)
  return names.sort((a, b) => a.localeCompare(b))
}

/**
 * The guests waiting for their OS type or addresses: no step of the plan names them, the next pass places them. One
 * line for all of them, cut after the first fifty (the whole list is the tooltip), once for the whole policy.
 */
export function DeferredNotice({ names }: { names: string[] }) {
  const t = useTranslations('microsegPilot.plan')
  if (names.length === 0) return null
  const shown = names.slice(0, MAX_NAMES_SHOWN).join(', ')
  return <Notice severity='info' text={t('deferred', { count: names.length, names: names.length > MAX_NAMES_SHOWN ? `${shown}, ...` : shown })} />
}
