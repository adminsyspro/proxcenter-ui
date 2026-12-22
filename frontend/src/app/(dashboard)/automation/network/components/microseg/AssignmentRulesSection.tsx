'use client'

import { useMemo, useState } from 'react'
import { Box, Chip, IconButton, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { microsegApi } from '@/lib/microseg/api'
import type { MicrosegAssignment, MicrosegPolicy, MicrosegZone } from '@/lib/microseg/types'

import AssignmentRuleDialog from './AssignmentRuleDialog'
import { summarizeCriteria } from './criteriaModel'
import { DialogErrorLine, useDialogAction } from './dialogParts'
import MicrosegConfirmDialog from './MicrosegConfirmDialog'
import { WriteTip, useMicrosegWrite } from './microsegAccess'
import PolicyPager, { usePaged } from './PolicyPager'
import TruncatedText from './TruncatedText'
import { useMembership } from './useMembership'
import { guestTextsBy, matchesSearch, searchNeedle, useMatchCount } from './policySearch'

type Props = {
  connectionId: string
  policy: MicrosegPolicy
  /** Re-reads the draft: after every write, and on a failure (a VERSION_CONFLICT included). */
  reloadPolicy: () => Promise<unknown>
  /** The clusters sharing the policy, whose membership gives each rule its count; the connection alone when absent. */
  clusterIds?: string[]
  /** The name of a cluster, shown on each guest of the preview of a shared policy. */
  clusterName?: (id: string) => string
  /** The search of the Policy sub-tab. */
  search?: string
  /** How many rules match the search (null without one). */
  onMatchCount?: (count: number | null) => void
}

type Translate = (key: string, values?: Record<string, string | number>) => string

function WriteIcon({ label, icon, disabled = false, onClick }: { label: string; icon: string; disabled?: boolean; onClick: () => void }) {
  const { canWrite } = useMicrosegWrite()
  return (
    <WriteTip title={label}>
      <IconButton size='small' aria-label={label} disabled={!canWrite || disabled} onClick={onClick} sx={{ flexShrink: 0 }}>
        <i className={icon} />
      </IconButton>
    </WriteTip>
  )
}

function RuleLine({ rule, position, zone, count, summary, open, canMoveUp, canMoveDown, busy, onToggle, onMove, onEdit, onDelete }: {
  rule: MicrosegAssignment
  position: number
  zone: MicrosegZone | undefined
  count: number | null
  summary: string
  open: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  busy: boolean
  onToggle: () => void
  onMove: (delta: -1 | 1) => void
  onEdit: () => void
  onDelete: () => void
}) {
  const t = useTranslations('microsegPilot.rules')
  const zoneName = zone?.name ?? t('deletedZone')
  const toggleLabel = open ? t('hideDetails', { position }) : t('showDetails', { position })
  return (
    <Box role='listitem' aria-label={t('ruleLabel', { position })} sx={{ borderBottom: 1, borderColor: 'divider', ...(open ? { bgcolor: 'action.selected' } : { '&:hover': { bgcolor: 'action.hover' } }) }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.5, minHeight: 44, minWidth: 0 }}>
        <Box component='i' className='ri-route-line' aria-hidden sx={{ fontSize: 18, flexShrink: 0, color: 'text.secondary' }} />
        <Tooltip title={zoneName}>
          <Box component='span' data-testid='rule-zone-dot' sx={{ width: 10, height: 10, borderRadius: '50%', flexShrink: 0, bgcolor: zone?.color || 'divider' }} />
        </Tooltip>
        {/* The size of a zone name and of a flow group: a rule or a group is an item of the policy as they are. */}
        <Typography noWrap variant='body1' sx={{ fontWeight: 600, flex: '0 1 auto', maxWidth: 160, minWidth: 0 }}>{zoneName}</Typography>
        <TruncatedText text={summary} variant='body1' color='text.secondary' sx={{ flex: '1 1 0', minWidth: 0 }} />
        <Tooltip title={count === null ? t('countUnknown') : t('countHint')}>
          <Chip size='small' variant='outlined' label={count === null ? '-' : t('count', { count })} sx={{ flexShrink: 0 }} />
        </Tooltip>
        <WriteIcon label={t('moveUp')} icon='ri-arrow-up-line' disabled={!canMoveUp || busy} onClick={() => onMove(-1)} />
        <WriteIcon label={t('moveDown')} icon='ri-arrow-down-line' disabled={!canMoveDown || busy} onClick={() => onMove(1)} />
        <WriteIcon label={t('edit')} icon='ri-pencil-line' disabled={busy} onClick={onEdit} />
        <WriteIcon label={t('delete')} icon='ri-delete-bin-line' disabled={busy} onClick={onDelete} />
        <Tooltip title={toggleLabel}>
          <IconButton size='small' aria-expanded={open} aria-label={toggleLabel} onClick={onToggle} sx={{ flexShrink: 0 }}>
            <i className={open ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} />
          </IconButton>
        </Tooltip>
      </Box>
      {open && (
        <Box sx={{ px: 1.5, pb: 1, pl: 6, display: 'grid', gridTemplateColumns: '110px minmax(0, 1fr)', rowGap: 0.5, columnGap: 2 }}>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('detailCriteria')}</Typography>
          <Typography variant='body2' sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>{summary}</Typography>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('detailZone')}</Typography>
          <Typography variant='body2'>{zoneName}</Typography>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('detailPosition')}</Typography>
          <Typography variant='body2'>{position}</Typography>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('detailComment')}</Typography>
          <Typography variant='body2' sx={{ color: rule.comment ? 'text.primary' : 'text.disabled', minWidth: 0, overflowWrap: 'anywhere' }}>{rule.comment || t('noComment')}</Typography>
        </Box>
      )}
    </Box>
  )
}

/**
 * The assignment rules of the draft, one line each in their order (the first rule that matches a guest wins): the
 * zone, what the rule says, how many guests it places, then move up and down, edit, delete and the chevron of the
 * detail. Ten per page; the search of the sub-tab keeps the rules whose zone, criteria, comment or placed guests hold its text (a rule
 * keeps its number and moves in the whole order). Every write carries the draft version and re-reads the draft.
 */
export default function AssignmentRulesSection({ connectionId, policy, reloadPolicy, clusterIds, clusterName, search, onMatchCount }: Props) {
  const t = useTranslations('microsegPilot.rules')
  const { canWrite } = useMicrosegWrite()
  const rules = useMemo(() => [...policy.assignments].sort((a, b) => a.position - b.position), [policy.assignments])
  const zonesById = useMemo(() => new Map(policy.zones.map(z => [z.id, z])), [policy.zones])
  const membership = useMembership(clusterIds ?? [connectionId])
  const counts = useMemo(() => {
    const byRule = new Map<string, number>()
    for (const g of membership.byGuest.values()) if (g.state === 'placed' && g.origin && g.origin !== 'tag') byRule.set(g.origin, (byRule.get(g.origin) ?? 0) + 1)
    return byRule
  }, [membership.byGuest])
  // The search of the sub-tab: the zone, what the rule says, its comment, and the guests it places (name or VMID).
  const needle = searchNeedle(search)
  const placedText = useMemo(() => guestTextsBy(membership.byGuest.values(), g => (g.state === 'placed' && g.origin && g.origin !== 'tag' ? [g.origin] : [])), [membership.byGuest])
  const shown = useMemo(
    () => rules.filter(rule => matchesSearch(needle, [zonesById.get(rule.zone_id)?.name, summarizeCriteria(rule.match, t as unknown as Translate), rule.comment, ...(placedText.get(rule.id) ?? [])])),
    [rules, needle, zonesById, t, placedText],
  )
  useMatchCount(needle, shown.length, onMatchCount)
  const paged = usePaged(shown)
  const api = useMemo(() => microsegApi(connectionId), [connectionId])
  const mover = useDialogAction()
  const removal = useDialogAction()
  const [open, setOpen] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ rule: MicrosegAssignment | null } | null>(null)
  const [deleting, setDeleting] = useState<MicrosegAssignment | null>(null)
  const summaryOf = (rule: MicrosegAssignment) => summarizeCriteria(rule.match, t as unknown as Translate)

  const move = (rule: MicrosegAssignment, index: number, delta: -1 | 1) => mover.run(async () => {
    try {
      await api.moveAssignment(rule.id, index + delta, policy.version)
    } finally {
      await reloadPolicy().catch(() => undefined)
    }
  })

  const confirmDelete = async () => {
    if (!deleting) return
    const ok = await removal.run(async () => {
      try {
        await api.deleteAssignment(deleting.id, policy.version)
      } finally {
        await reloadPolicy().catch(() => undefined)
      }
    })
    if (ok) setDeleting(null)
  }

  return (
    <Box component='section' aria-label={t('title')}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
        <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('title')}</Typography>
        <WriteTip title={t('add')}>
          <IconButton size='small' color='primary' aria-label={t('add')} onClick={() => setEditing({ rule: null })} disabled={!canWrite}>
            <i className='ri-add-line' />
          </IconButton>
        </WriteTip>
      </Box>
      {mover.error && <Box sx={{ mb: 1 }}><DialogErrorLine message={mover.error} /></Box>}
      {rules.length === 0 && <Typography sx={{ color: 'text.secondary', pb: 1.5 }}>{t('empty')}</Typography>}
      {rules.length > 0 && shown.length === 0 && <Typography sx={{ color: 'text.secondary', pb: 1.5 }}>{t('noMatch')}</Typography>}
      {shown.length > 0 && (
        <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, bgcolor: 'background.paper', overflow: 'hidden' }}>
          <Box role='list'>
            {paged.rows.map(rule => {
              const index = rules.indexOf(rule)
              return (
                <RuleLine
                  key={rule.id}
                  rule={rule}
                  position={index + 1}
                  zone={zonesById.get(rule.zone_id)}
                  count={membership.computed ? counts.get(rule.id) ?? 0 : null}
                  summary={summaryOf(rule)}
                  open={open === rule.id}
                  canMoveUp={index > 0}
                  canMoveDown={index < rules.length - 1}
                  busy={mover.busy}
                  onToggle={() => setOpen(open === rule.id ? null : rule.id)}
                  onMove={delta => { void move(rule, index, delta) }}
                  onEdit={() => setEditing({ rule })}
                  onDelete={() => { removal.reset(); setDeleting(rule) }}
                />
              )
            })}
          </Box>
        </Box>
      )}
      <PolicyPager count={paged.count} page={paged.page} size={paged.size} onPage={paged.setPage} />
      {editing && <AssignmentRuleDialog open connectionId={connectionId} policy={policy} assignment={editing.rule} clusterIds={clusterIds} clusterName={clusterName} reloadPolicy={reloadPolicy} onClose={() => setEditing(null)} />}
      <MicrosegConfirmDialog
        open={deleting !== null}
        title={deleting ? t('deleteDialog.title', { position: rules.indexOf(deleting) + 1 }) : ''}
        body={t('deleteDialog.body')}
        confirmLabel={t('deleteDialog.confirm')}
        color='error'
        busy={removal.busy}
        error={removal.error}
        onConfirm={confirmDelete}
        onCancel={() => setDeleting(null)}
      />
    </Box>
  )
}
