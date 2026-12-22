'use client'

import { createContext, useContext } from 'react'
import { Box, Button, Chip, IconButton, ListItemIcon, ListItemText, Menu, MenuItem, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { StatusIcon } from '@/app/(dashboard)/infrastructure/inventory/components/TreeIcons'
import type { DiffKind } from '@/lib/microseg/pendingChanges'
import type { GuestRef, MicrosegAssignment, MicrosegFlow, MicrosegZone, ZoneState } from '@/lib/microseg/types'

import DiffChip from './DiffChip'
import FlowSummary from './FlowSummary'
import PolicyPager, { usePaged } from './PolicyPager'
import { flowsOfZone, memberId, placedByRule, type ZoneMember } from './zoneModel'
import { WriteTip, useMicrosegClusterWrite, useMicrosegWrite } from './microsegAccess'
import { STATE_VISUAL } from './ZoneStateChip'
import TruncatedText from './TruncatedText'

const STATES: ZoneState[] = ['observe', 'enforce', 'disabled']
export const STATE_DOT: Record<ZoneState, string> = { disabled: '#9e9e9e', observe: '#ed6c02', enforce: '#4caf50' }

/** What a zone card and its details take (ZoneCard.tsx). */
export type ZoneRowProps = {
  zone: MicrosegZone
  members: ZoneMember[]
  /** False while the guest list is loading or failed: the member count is then unknown. */
  membersKnown: boolean
  flows: MicrosegFlow[]
  zonesById: Map<string, MicrosegZone>
  onEdit: (zone: MicrosegZone) => void
  onDelete: (zone: MicrosegZone) => void
  onSetState: (zone: MicrosegZone, state: ZoneState) => void
  /** Blocks or reopens the outbound of the zone; without it the zone only shows its outbound state. */
  onSetEgress?: (zone: MicrosegZone, action: 'block' | 'reopen') => void
  onAssign: (zone: MicrosegZone) => void
  /** Takes a member out of its zone, through its own cluster (`connectionId`). */
  /** `exclude`: the member was placed by a rule, it is excluded from the rules instead of losing a tag. */
  onRemoveMember: (ref: GuestRef, connectionId: string, exclude?: boolean) => void
  /** A member removal is in flight: the remove buttons wait. */
  removeBusy?: boolean
  /** How the zone differs from the applied revision, and each flow; null while the revision is read. */
  diffKind?: DiffKind
  flowDiff: ReadonlyMap<string, DiffKind> | null
  open: boolean
  onToggle: () => void
  onAddFlow: (zone: MicrosegZone) => void
  onEditFlow: (flow: MicrosegFlow) => void
  onDeleteFlow: (flow: MicrosegFlow) => void
}

/** The zone actions show on hover or focus, and always on a touch screen (no hover). */
export const HOVER_ACTIONS = {
  '& .zone-actions': { opacity: 0, transition: 'opacity 120ms' },
  '&:hover .zone-actions, &:focus-within .zone-actions': { opacity: 1 },
  '@media (hover: none)': { '& .zone-actions': { opacity: 1 } },
}

/** The shield of the zone in its color, with a dot for its state. */
export function ZoneGlyph({ zone, label }: { zone: MicrosegZone; label: string }) {
  return (
    <Tooltip title={label}>
      <Box component='span' sx={{ position: 'relative', display: 'inline-flex', width: 18, height: 18, flexShrink: 0 }}>
        <i className='ri-shield-fill' style={{ fontSize: 18, color: zone.color || undefined, opacity: zone.state === 'disabled' ? 0.5 : 1 }} />
        <Box
          component='span'
          sx={{
            position: 'absolute', bottom: -2, right: -3, width: 9, height: 9, borderRadius: '50%', bgcolor: STATE_DOT[zone.state],
            border: '1.5px solid', borderColor: 'background.paper',
          }}
        />
      </Box>
    </Tooltip>
  )
}

/** The change queued for a tagged member: its removal, or its move to another zone. */
export function MemberChangeChip({ member }: { member: ZoneMember }) {
  const t = useTranslations('microsegPilot.policy.zone')
  if (member.change?.kind === 'removal') {
    return (
      <Tooltip title={t('memberRemovalHint')}>
        <Chip size='small' color='warning' variant='outlined' label={t('memberRemoval')} sx={{ flexShrink: 0 }} />
      </Tooltip>
    )
  }
  if (member.change?.kind === 'exclusion') {
    return (
      <Tooltip title={t('memberExcludedHint')}>
        <Chip size='small' color='warning' variant='outlined' label={t('memberExcluded')} sx={{ flexShrink: 0 }} />
      </Tooltip>
    )
  }
  if (member.change?.kind === 'move') {
    return (
      <Tooltip title={t('memberMoveHint', { zone: member.change.zoneName })}>
        <Chip size='small' color='warning' variant='outlined' label={t('memberMove', { zone: member.change.zoneName })} sx={{ flexShrink: 1, minWidth: 0, maxWidth: 200 }} />
      </Tooltip>
    )
  }
  return null
}

/** The mark of a member an assignment rule placed in its zone (a tagged one carries none). */
/** The number (1 first) of each assignment rule of the draft, by id, in the order the rules are tried. */
export function rulePositions(assignments: readonly Pick<MicrosegAssignment, 'id' | 'position'>[]): ReadonlyMap<string, number> {
  return new Map([...assignments].sort((a, b) => a.position - b.position).map((a, i) => [a.id, i + 1]))
}

/** The rule numbers the origin of a member says (`rulePositions` of the draft): none until a screen provides them. */
export const RulePositionsContext = createContext<ReadonlyMap<string, number>>(new Map())

/** "By rule 2": the member was placed by an assignment rule, its number in the draft (just "By rule" for a rule it no longer has). */
export function MemberOriginChip({ member, positions }: { member: ZoneMember; positions?: ReadonlyMap<string, number> }) {
  const t = useTranslations('microsegPilot.policy.zone')
  const provided = useContext(RulePositionsContext)
  if (!placedByRule(member)) return null
  const position = (positions ?? provided).get(member.origin ?? '')
  return (
    <Tooltip title={t('memberByRuleHint')}>
      <Chip size='small' variant='outlined' label={position ? t('memberByRuleN', { position }) : t('memberByRule')} data-testid='member-by-rule' sx={{ flexShrink: 0 }} />
    </Tooltip>
  )
}

/** The three states of a zone, the current one disabled. */
export function ZoneStateMenu({ zone, anchor, onClose, onPick }: { zone: MicrosegZone; anchor: HTMLElement | null; onClose: () => void; onPick: (state: ZoneState) => void }) {
  const t = useTranslations('microsegPilot.policy.zone')
  return (
    <Menu anchorEl={anchor} open={!!anchor} onClose={onClose}>
      {STATES.map(state => (
        <MenuItem key={state} disabled={state === zone.state} onClick={() => { onClose(); onPick(state) }}>
          <ListItemIcon sx={{ minWidth: 28, color: STATE_VISUAL[state].palette }}><i className={STATE_VISUAL[state].icon} style={{ fontSize: 18 }} /></ListItemIcon>
          <ListItemText>{t(`setState.${state}`)}</ListItemText>
        </MenuItem>
      ))}
    </Menu>
  )
}

function MemberLine({ member, busy, onRemove }: { member: ZoneMember; busy: boolean; onRemove: (exclude: boolean) => void }) {
  const t = useTranslations('microsegPilot.policy.zone')
  // A member is written through its own cluster: the right on that cluster is enough.
  const canWrite = useMicrosegClusterWrite().canWriteOn(member.connectionId)
  const { guest, ref } = member
  const name = guest?.name ?? `${ref.type}/${ref.vmid}`
  const where = `${ref.vmid} · ${ref.node}`
  const byRule = placedByRule(member)
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, minHeight: 28 }}>
      {guest
        ? <StatusIcon type='vm' vmType={guest.type} status={guest.status} />
        : <i className='ri-question-line' style={{ opacity: 0.6 }} />}
      <TruncatedText text={name} sx={{ flex: '0 1 auto' }} />
      <Typography noWrap variant='body2' sx={{ color: 'text.secondary', flex: '1 1 0', minWidth: 0 }}>{where}</Typography>
      {member.pending && <Chip size='small' color='warning' variant='outlined' label={t('memberPending')} sx={{ flexShrink: 0 }} />}
      <MemberOriginChip member={member} />
      <MemberChangeChip member={member} />
      <WriteTip allowed={canWrite} title={byRule ? t('excludeMember') : t('removeMember')}>
        <IconButton size='small' aria-label={byRule ? t('excludeMember') : t('removeMember')} disabled={!canWrite || busy || member.change?.kind === 'removal' || member.change?.kind === 'exclusion'} onClick={() => onRemove(byRule)} sx={{ flexShrink: 0 }}>
          <i className={byRule ? 'ri-forbid-2-line' : 'ri-close-line'} />
        </IconButton>
      </WriteTip>
    </Box>
  )
}

type FlowLinesProps = Pick<ZoneRowProps, 'zonesById' | 'flowDiff' | 'onEditFlow' | 'onDeleteFlow'> & { title: string; flows: MicrosegFlow[] }

function FlowLines({ title, flows, zonesById, flowDiff, onEditFlow, onDeleteFlow }: FlowLinesProps) {
  const t = useTranslations('microsegPilot.policy')
  const { canWrite } = useMicrosegWrite()
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{title}</Typography>
      {flows.length === 0
        ? <Typography variant='body2' sx={{ color: 'text.disabled' }}>{t('zone.noFlows')}</Typography>
        : flows.map(flow => (
          <Box key={flow.id} sx={{ display: 'flex', minHeight: 32, alignItems: 'center', gap: 0.5, minWidth: 0 }}>
            <FlowSummary flow={flow} zonesById={zonesById} />
            <DiffChip kind={flowDiff?.get(flow.id)} />
            <WriteTip title={t('flow.edit')}>
              <IconButton size='small' aria-label={t('flow.edit')} disabled={!canWrite} onClick={() => onEditFlow(flow)}><i className='ri-pencil-line' /></IconButton>
            </WriteTip>
            <WriteTip title={t('flow.delete')}>
              <IconButton size='small' aria-label={t('flow.delete')} disabled={!canWrite} onClick={() => onDeleteFlow(flow)}><i className='ri-delete-bin-line' /></IconButton>
            </WriteTip>
          </Box>
        ))}
    </Box>
  )
}

type DetailsProps = Pick<ZoneRowProps, 'zone' | 'members' | 'membersKnown' | 'flows' | 'zonesById' | 'onAssign' | 'onRemoveMember' | 'removeBusy' | 'flowDiff' | 'onEditFlow' | 'onDeleteFlow'>

/** Two columns side by side: the members on the left, the incoming and outgoing flows on the right (stacked when narrow). */
export function ZoneDetails({ zone, members, membersKnown, flows, zonesById, onAssign, onRemoveMember, removeBusy, ...flowProps }: DetailsProps) {
  const t = useTranslations('microsegPilot.policy.zone')
  // Assigning writes the members of each guest's cluster: the right on one cluster of the policy opens it.
  const { canWriteSome: canAssign } = useMicrosegClusterWrite()
  const paged = usePaged(members)
  const { incoming, outgoing } = flowsOfZone(zone.id, flows)

  return (
    <Box sx={{ px: 2, pb: 1.5, minWidth: 0, display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 1fr) minmax(0, 1fr)' }, gap: { xs: 1.5, md: 3 } }}>
      <Box component='section' sx={{ minWidth: 0 }} aria-label={t('membersTitle')}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', flex: 1 }}>{t('membersTitle')}</Typography>
          <WriteTip allowed={canAssign}>
            <Button size='small' startIcon={<i className='ri-add-circle-line' />} disabled={!canAssign} onClick={() => onAssign(zone)}>{t('assign')}</Button>
          </WriteTip>
        </Box>
        {membersKnown && members.length === 0 && <Typography variant='body2' sx={{ color: 'text.disabled' }}>{t('noMembers')}</Typography>}
        {!membersKnown && <Typography variant='body2' sx={{ color: 'text.disabled' }}>{t('membersUnknown')}</Typography>}
        {paged.rows.map(m => <MemberLine key={memberId(m)} member={m} busy={!!removeBusy} onRemove={exclude => onRemoveMember(m.ref, m.connectionId, exclude)} />)}
        <PolicyPager count={paged.count} page={paged.page} size={paged.size} onPage={paged.setPage} />
      </Box>
      <Box component='section' sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }} aria-label={t('flowsTitle')}>
        <FlowLines title={t('incoming')} flows={incoming} zonesById={zonesById} {...flowProps} />
        <FlowLines title={t('outgoing')} flows={outgoing} zonesById={zonesById} {...flowProps} />
      </Box>
    </Box>
  )
}
