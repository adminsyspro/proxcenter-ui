'use client'

import { useMemo, useState } from 'react'
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, TextField, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { microsegApi } from '@/lib/microseg/api'
import type { Criterion, MicrosegPolicy, MicrosegSelection, SelectionGuest } from '@/lib/microseg/types'

import CriteriaEditor from './CriteriaEditor'
import { criteriaValid, emptyCriterion } from './criteriaModel'
import { DialogErrorLine, FormRow, ONE_LINE_SX, OneLine, useDialogAction } from './dialogParts'
import { useMicrosegWrite } from './microsegAccess'
import SelectionGuestPicker from './SelectionGuestPicker'
import { MAX_SELECTION_GUESTS, MAX_SELECTION_RULES, legacyConnection, splitMembers, withGuestClusters, type GroupGuestLine } from './selectionModel'
import TruncatedText from './TruncatedText'
import { useMembership } from './useMembership'
import { useMembershipPreview } from './useMembershipPreview'
import { ColorPicker } from './ZoneDialog'
import { ZONE_COLORS, ZONE_NAME_RE } from './zoneForm'

type Props = {
  open: boolean
  /** The connection the policy is written through. */
  connectionId: string
  /** The clusters sharing the policy; the connection alone when absent. */
  clusterIds?: string[]
  clusterName?: (id: string) => string
  policy: MicrosegPolicy
  /** The group to edit, or null for a new one. */
  selection: MicrosegSelection | null
  /** Re-reads the draft: after a save, and on a failure (a VERSION_CONFLICT included). */
  reloadPolicy: () => Promise<unknown>
  onClose: () => void
}

/** The lines of one of the two preview lists shown at most. */
const SHOWN_LINES = 100

function GuestLines({ title, lines, empty, testId }: { title: string; lines: GroupGuestLine[]; empty: string; testId: string }) {
  const t = useTranslations('microsegPilot.groups.preview')
  return (
    <Box data-testid={testId} sx={{ minWidth: 0 }}>
      <Typography variant='body2' fontWeight={600} noWrap>{title}</Typography>
      {lines.length === 0 ? <OneLine text={empty} /> : (
        <Box role='list' aria-label={title} sx={{ maxHeight: 132, overflowY: 'auto', border: 1, borderColor: 'divider', borderRadius: 1, bgcolor: 'background.paper' }}>
          {lines.slice(0, SHOWN_LINES).map(l => (
            <Box key={l.key} role='listitem' aria-label={l.name || String(l.vmid)} sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1, minHeight: 28, minWidth: 0 }}>
              <Box component='i' className='ri-computer-line' aria-hidden sx={{ fontSize: 14, color: 'text.secondary', flexShrink: 0 }} />
              <TruncatedText text={l.name || String(l.vmid)} variant='body2' sx={{ flex: '0 1 auto' }} />
              <Typography noWrap variant='body2' color='text.secondary' sx={{ flex: '1 1 0', minWidth: 0 }}>{`${l.vmid}${l.node ? ` · ${l.node}` : ''}`}</Typography>
            </Box>
          ))}
          {lines.length > SHOWN_LINES && <Typography variant='body2' color='text.secondary' sx={{ px: 1 }}>{t('more', { count: lines.length - SHOWN_LINES })}</Typography>}
        </Box>
      )}
    </Box>
  )
}

/**
 * Creates or edits a group: its name (fixed once created), a label, a colour, its rules (a guest is in the group when
 * it matches one rule, the criteria of a rule being AND-ed) and the guests picked by hand. The preview, asked of the
 * orchestrator, shows two lists: the members, and the guests that match without sitting in an active zone (not counted).
 */
export default function SelectionDialog({ open, connectionId, clusterIds, clusterName, policy, selection, reloadPolicy, onClose }: Props) {
  const t = useTranslations('microsegPilot.groups')
  const tc = useTranslations('common')
  const { canWrite, hint } = useMicrosegWrite()
  const { busy, error, run } = useDialogAction()
  const groupIds = clusterIds ?? [connectionId]
  const tagPrefix = policy.policy.tag_prefix
  const [name, setName] = useState(selection?.name ?? '')
  const [label, setLabel] = useState(selection?.label ?? '')
  const [color, setColor] = useState(selection?.color || ZONE_COLORS[0])
  const [rules, setRules] = useState<Criterion[][]>(() => (selection ? selection.rules.map(r => r.map(c => ({ ...c }))) : [[emptyCriterion()]]))
  // A guest saved without a cluster is the policy's first connection's, never the tab's.
  const legacy = legacyConnection(policy)
  const [guests, setGuests] = useState<SelectionGuest[]>(() => withGuestClusters(selection?.guests ?? [], legacy))
  const membership = useMembership(groupIds)

  const nameError = (() => {
    if (selection) return null
    if (!ZONE_NAME_RE.test(name)) return name === '' ? null : t('dialog.nameInvalid')
    return policy.selections.some(s => s.name === name) ? t('dialog.nameTaken') : null
  })()
  const rulesValid = rules.every(r => criteriaValid(r, tagPrefix))
  const countError = rules.length > MAX_SELECTION_RULES ? t('dialog.tooManyRules', { max: MAX_SELECTION_RULES }) : guests.length > MAX_SELECTION_GUESTS ? t('dialog.tooManyGuests', { max: MAX_SELECTION_GUESTS }) : null
  const nothing = rules.length === 0 && guests.length === 0
  const valid = (selection ? true : ZONE_NAME_RE.test(name) && !nameError) && rulesValid && !nothing && !countError

  const asked = open && rules.length > 0 && rulesValid && rules.length <= MAX_SELECTION_RULES
  const preview = useMembershipPreview(groupIds, asked, { rules })
  const split = useMemo(() => {
    if (!membership.computed) return null
    if (rules.length === 0) return splitMembers([], guests, membership, policy.zones, legacy)
    if (preview.status !== 'ready' || !preview.preview.computed) return null
    return splitMembers(preview.preview.matches, guests, membership, policy.zones, legacy)
  }, [membership, rules.length, guests, preview, policy.zones, legacy])

  const patchRule = (i: number, next: Criterion[]) => setRules(rules.map((r, j) => (j === i ? next : r)))

  const save = async () => {
    if (!valid || !canWrite) return
    const ok = await run(async () => {
      try {
        await microsegApi(connectionId).saveSelection({
          ...(selection ? { id: selection.id } : {}), version: policy.version, name: selection?.name ?? name, label: label.trim(), color, rules,
          // Each guest names its cluster: the orchestrator reads one sent without as the cluster of the request. One
          // whose cluster left the policy is on none of its clusters: it is not sent back.
          guests: guests.filter(g => g.connection_id),
        })
      } catch (e) {
        await reloadPolicy().catch(() => undefined)
        throw e
      }
      await reloadPolicy().catch(() => undefined)
    })
    if (ok) onClose()
  }

  const previewNote = (() => {
    if (nothing) return t('preview.incomplete')
    if (rules.length > 0 && !asked) return t('preview.incomplete')
    if (!membership.computed || (rules.length > 0 && preview.status === 'ready' && !preview.preview.computed)) return t('preview.notComputed')
    if (rules.length > 0 && preview.status === 'loading') return t('preview.loading')
    if (rules.length > 0 && preview.status === 'failed') return t('preview.failed')
    return null
  })()

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth='md' fullWidth aria-labelledby='microseg-group-title'>
      <DialogTitle id='microseg-group-title' sx={ONE_LINE_SX}>{selection ? t('dialog.titleEdit') : t('dialog.titleNew')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
          <FormRow label={t('dialog.name')} htmlFor='microseg-group-name' tip={t('dialog.nameTip')} below={nameError ? <Typography variant='caption' color='error' sx={{ display: 'block', mt: 0.5 }}>{nameError}</Typography> : undefined}>
            <TextField
              id='microseg-group-name'
              size='small'
              fullWidth
              value={name}
              onChange={e => setName(e.target.value)}
              disabled={!canWrite || busy || selection !== null}
              error={!!nameError}
              slotProps={{ htmlInput: { maxLength: 14 } }}
            />
          </FormRow>
          <FormRow label={t('dialog.label')} htmlFor='microseg-group-label'>
            <TextField id='microseg-group-label' size='small' fullWidth value={label} onChange={e => setLabel(e.target.value)} placeholder={t('dialog.labelPlaceholder')} disabled={!canWrite || busy} />
          </FormRow>
          <FormRow label={t('dialog.color')}>
            <Box sx={{ pointerEvents: !canWrite || busy ? 'none' : 'auto', opacity: !canWrite || busy ? 0.6 : 1 }}>
              <ColorPicker value={color} onChange={setColor} label={t('dialog.color')} />
            </Box>
          </FormRow>
          {rules.map((rule, i) => (
            <FormRow key={`rule-${i}`} label={t('dialog.rule', { n: i + 1 })} tip={i === 0 ? t('dialog.ruleTip') : undefined}>
              <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.5, width: '100%', py: 0.5, minWidth: 0 }}>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <CriteriaEditor value={rule} onChange={next => patchRule(i, next)} tagPrefix={tagPrefix} disabled={!canWrite || busy} />
                </Box>
                <Tooltip title={t('dialog.removeRule', { n: i + 1 })}>
                  <span>
                    <IconButton size='small' aria-label={t('dialog.removeRule', { n: i + 1 })} disabled={!canWrite || busy} onClick={() => setRules(rules.filter((_, j) => j !== i))}>
                      <i className='ri-delete-bin-line' />
                    </IconButton>
                  </span>
                </Tooltip>
              </Box>
            </FormRow>
          ))}
          <FormRow label={rules.length === 0 ? t('dialog.rules') : ''}>
            <Button size='small' startIcon={<i className='ri-add-line' />} disabled={!canWrite || busy || rules.length >= MAX_SELECTION_RULES} onClick={() => setRules([...rules, [emptyCriterion()]])}>
              {t('dialog.addRule')}
            </Button>
          </FormRow>
          <FormRow label={t('dialog.guests')} tip={t('dialog.guestsTip')}>
            <SelectionGuestPicker
              connectionId={legacy}
              clusterIds={groupIds}
              clusterName={clusterName}
              value={guests}
              onChange={setGuests}
              disabled={!canWrite || busy}
              label={t('dialog.guests')}
              placeholder={t('dialog.guestsPlaceholder')}
            />
          </FormRow>
          <Box aria-live='polite' data-testid='group-preview' sx={{ display: 'flex', flexDirection: 'column', gap: 1, minHeight: 24 }}>
            {previewNote && <OneLine text={previewNote} color={preview.status === 'failed' && rules.length > 0 ? 'error.main' : 'text.secondary'} />}
            {!previewNote && split && (
              <>
                {rules.length > 0 && preview.status === 'ready' && preview.preview.missing.length > 0 && (
                  <OneLine text={t('preview.partial', { answered: preview.preview.answered, total: preview.preview.total })} color='warning.main' />
                )}
                <GuestLines testId='group-members' title={t('preview.members', { count: split.members.length })} lines={split.members} empty={t('preview.noMembers')} />
                <GuestLines testId='group-outside' title={t('preview.outside', { count: split.outside.length })} lines={split.outside} empty={t('preview.noOutside')} />
                {split.outside.length > 0 && <OneLine text={t('preview.outsideHint')} />}
                {split.unknown.length > 0 && <GuestLines testId='group-unknown' title={t('preview.unknown', { count: split.unknown.length })} lines={split.unknown} empty='' />}
              </>
            )}
          </Box>
          {nothing && <OneLine text={t('dialog.needOne')} color='error.main' />}
          {countError && <OneLine text={countError} color='error.main' />}
          {error && <DialogErrorLine message={error} />}
          {!canWrite && <OneLine text={hint} />}
        </Box>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} disabled={busy}>{canWrite ? tc('cancel') : t('dialog.close')}</Button>
        {canWrite && <Button variant='contained' onClick={save} disabled={busy || !valid}>{t('dialog.save')}</Button>}
      </DialogActions>
    </Dialog>
  )
}
