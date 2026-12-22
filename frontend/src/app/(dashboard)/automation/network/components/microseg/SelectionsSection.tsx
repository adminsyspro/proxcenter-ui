'use client'

import { useMemo, useState } from 'react'
import { Box, Chip, IconButton, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { microsegApi, MicrosegApiError } from '@/lib/microseg/api'
import type { MicrosegPolicy, MicrosegSelection } from '@/lib/microseg/types'

import { summarizeCriteria } from './criteriaModel'
import { useDialogAction } from './dialogParts'
import MicrosegConfirmDialog from './MicrosegConfirmDialog'
import { WriteTip, useMicrosegWrite } from './microsegAccess'
import PolicyPager, { usePaged } from './PolicyPager'
import SelectionDialog from './SelectionDialog'
import { flowsUsing, memberCount } from './selectionModel'
import TruncatedText from './TruncatedText'
import { useMembership } from './useMembership'
import { guestTextsBy, matchesSearch, searchNeedle, useMatchCount } from './policySearch'

type Props = {
  connectionId: string
  policy: MicrosegPolicy
  /** Re-reads the draft: after every write, and on a failure (a VERSION_CONFLICT included). */
  reloadPolicy: () => Promise<unknown>
  /** The clusters sharing the policy, whose membership gives each group its count; the connection alone when absent. */
  clusterIds?: string[]
  clusterName?: (id: string) => string
  /** Opens the flows citing a group (the Flows section filtered on it). */
  onShowFlows?: (selection: MicrosegSelection) => void
  /** The search of the Policy sub-tab. */
  search?: string
  /** How many groups match the search (null without one). */
  onMatchCount?: (count: number | null) => void
}

type Translate = (key: string, values?: Record<string, string | number>) => string

function WriteIcon({ label, icon, onClick }: { label: string; icon: string; onClick: () => void }) {
  const { canWrite } = useMicrosegWrite()
  return (
    <WriteTip title={label}>
      <IconButton size='small' aria-label={label} disabled={!canWrite} onClick={onClick} sx={{ flexShrink: 0 }}>
        <i className={icon} />
      </IconButton>
    </WriteTip>
  )
}

function GroupLine({ selection, summary, count, flows, open, onToggle, onEdit, onDelete, onShowFlows }: {
  selection: MicrosegSelection
  summary: string
  count: number | null
  /** The flows citing the group: a chip that opens them when the section is given a way to. */
  flows: number
  onShowFlows?: () => void
  open: boolean
  onToggle: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const t = useTranslations('microsegPilot.groups')
  const toggleLabel = open ? t('hideDetails', { name: selection.name }) : t('showDetails', { name: selection.name })
  return (
    <Box role='listitem' aria-label={t('rowLabel', { name: selection.name })} sx={{ borderBottom: 1, borderColor: 'divider', ...(open ? { bgcolor: 'action.selected' } : { '&:hover': { bgcolor: 'action.hover' } }) }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.5, minHeight: 44, minWidth: 0 }}>
        <Box component='i' className='ri-focus-3-line' aria-hidden sx={{ fontSize: 18, flexShrink: 0, color: 'text.secondary' }} />
        <Box component='span' data-testid='group-dot' sx={{ width: 10, height: 10, borderRadius: '50%', flexShrink: 0, bgcolor: selection.color || 'divider' }} />
        {/* The size of a zone name and of a flow group: a rule or a group is an item of the policy as they are. */}
        <Typography noWrap variant='body1' sx={{ fontWeight: 600, flex: '0 1 auto', maxWidth: 160, minWidth: 0 }}>{selection.name}</Typography>
        <TruncatedText text={summary} variant='body1' color='text.secondary' sx={{ flex: '1 1 0', minWidth: 0 }} />
        <Tooltip title={count === null ? t('countUnknown') : t('countHint')}>
          <Chip size='small' variant='outlined' label={count === null ? '-' : t('count', { count })} sx={{ flexShrink: 0 }} />
        </Tooltip>
        {onShowFlows && flows > 0 && (
          <Tooltip title={t('showFlows', { name: selection.label || selection.name })}>
            <Chip size='small' variant='outlined' clickable onClick={onShowFlows} icon={<i className='ri-arrow-left-right-line' />} label={t('flowsCount', { count: flows })} sx={{ flexShrink: 0 }} />
          </Tooltip>
        )}
        <WriteIcon label={t('edit')} icon='ri-pencil-line' onClick={onEdit} />
        <WriteIcon label={t('delete')} icon='ri-delete-bin-line' onClick={onDelete} />
        <Tooltip title={toggleLabel}>
          <IconButton size='small' aria-expanded={open} aria-label={toggleLabel} onClick={onToggle} sx={{ flexShrink: 0 }}>
            <i className={open ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} />
          </IconButton>
        </Tooltip>
      </Box>
      {open && (
        <Box sx={{ px: 1.5, pb: 1, pl: 6, display: 'grid', gridTemplateColumns: '110px minmax(0, 1fr)', rowGap: 0.5, columnGap: 2 }}>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('detailName')}</Typography>
          <Typography variant='body2' sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>{selection.name}</Typography>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('detailLabel')}</Typography>
          <Typography variant='body2' sx={{ color: selection.label ? 'text.primary' : 'text.disabled', minWidth: 0, overflowWrap: 'anywhere' }}>{selection.label || t('noLabel')}</Typography>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('detailRules')}</Typography>
          <Typography variant='body2' sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>{selection.rules.length === 0 ? t('noRules') : summary}</Typography>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('detailGuests')}</Typography>
          <Typography variant='body2' sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>{selection.guests.length === 0 ? t('noGuests') : selection.guests.map(g => g.name || g.vmid).join(', ')}</Typography>
        </Box>
      )}
    </Box>
  )
}

/**
 * The dynamic groups of the draft, one line each: colour, name, what selects its guests (the rules, OR-ed, and the
 * guests picked by hand), how many guests it holds (those placed in an active zone), the flows citing it (a chip that opens
 * them), then edit, delete and the chevron of
 * the detail. Ten per page; the search of the sub-tab keeps the groups whose name, label, rules, picked guests or members
 * hold it. A delete refused because a flow cites the group says by how many, in the themed dialog.
 */
export default function SelectionsSection({ connectionId, policy, reloadPolicy, clusterIds, clusterName, onShowFlows, search, onMatchCount }: Props) {
  const t = useTranslations('microsegPilot.groups')
  const tr = useTranslations('microsegPilot.rules')
  const { canWrite } = useMicrosegWrite()
  const selections = useMemo(() => [...policy.selections].sort((a, b) => a.name.localeCompare(b.name)), [policy.selections])
  const membership = useMembership(clusterIds ?? [connectionId])
  // The search of the sub-tab: the name, the label, the rules and the guests picked by hand.
  // The search of the sub-tab also finds a group by the name or VMID of a member.
  const needle = searchNeedle(search)
  const membersText = useMemo(() => guestTextsBy(membership.byGuest.values(), g => g.selections), [membership.byGuest])
  const shown = useMemo(
    () => selections.filter(s => matchesSearch(needle, [s.name, s.label, ...s.rules.map(r => summarizeCriteria(r, tr as unknown as Translate)), ...s.guests.map(g => g.name || g.vmid), ...(membersText.get(s.id) ?? [])])),
    [selections, needle, tr, membersText],
  )
  useMatchCount(needle, shown.length, onMatchCount)
  const paged = usePaged(shown)
  const removal = useDialogAction()
  const [open, setOpen] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ selection: MicrosegSelection | null } | null>(null)
  const [deleting, setDeleting] = useState<MicrosegSelection | null>(null)

  const summaryOf = (s: MicrosegSelection) => {
    const parts = s.rules.map(r => summarizeCriteria(r, tr as unknown as Translate))
    if (s.guests.length > 0) parts.push(t('guestsCount', { count: s.guests.length }))
    return parts.join(` ${t('or')} `)
  }

  const confirmDelete = async () => {
    if (!deleting) return
    const target = deleting
    const ok = await removal.run(async () => {
      try {
        await microsegApi(connectionId).deleteSelection(target.id, policy.version)
      } finally {
        await reloadPolicy().catch(() => undefined)
      }
    }, e => (e instanceof MicrosegApiError && e.code === 'IN_USE' ? t('deleteDialog.inUse', { count: flowsUsing(target.id, policy.flows, e.serverMessage) }) : null))
    if (ok) setDeleting(null)
  }

  return (
    <Box component='section' aria-label={t('title')}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
        <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('title')}</Typography>
        <WriteTip title={t('add')}>
          <IconButton size='small' color='primary' aria-label={t('add')} onClick={() => setEditing({ selection: null })} disabled={!canWrite}>
            <i className='ri-add-line' />
          </IconButton>
        </WriteTip>
      </Box>
      {selections.length === 0 && <Typography sx={{ color: 'text.secondary', pb: 1.5 }}>{t('empty')}</Typography>}
      {selections.length > 0 && shown.length === 0 && <Typography sx={{ color: 'text.secondary', pb: 1.5 }}>{t('noMatch')}</Typography>}
      {shown.length > 0 && (
        <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, bgcolor: 'background.paper', overflow: 'hidden' }}>
          <Box role='list'>
            {paged.rows.map(s => (
              <GroupLine
                key={s.id}
                selection={s}
                summary={summaryOf(s)}
                count={memberCount(s, membership)}
                flows={flowsUsing(s.id, policy.flows)}
                onShowFlows={onShowFlows ? () => onShowFlows(s) : undefined}
                open={open === s.id}
                onToggle={() => setOpen(open === s.id ? null : s.id)}
                onEdit={() => setEditing({ selection: s })}
                onDelete={() => { removal.reset(); setDeleting(s) }}
              />
            ))}
          </Box>
        </Box>
      )}
      <PolicyPager count={paged.count} page={paged.page} size={paged.size} onPage={paged.setPage} />
      {editing && (
        <SelectionDialog open connectionId={connectionId} clusterIds={clusterIds} clusterName={clusterName} policy={policy} selection={editing.selection} reloadPolicy={reloadPolicy} onClose={() => setEditing(null)} />
      )}
      <MicrosegConfirmDialog
        open={deleting !== null}
        title={deleting ? t('deleteDialog.title', { name: deleting.name }) : ''}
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
