'use client'

import { useMemo, useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControl, MenuItem, Select, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { SMALL_SELECT_SX } from '@/components/settings/destinations/DestinationDialogParts'
import { microsegApi } from '@/lib/microseg/api'
import { clusterGuestId } from '@/lib/microseg/pendingChanges'
import type { Criterion, MicrosegAssignment, MicrosegPolicy } from '@/lib/microseg/types'

import CriteriaEditor from './CriteriaEditor'
import { criteriaValid, emptyCriterion } from './criteriaModel'
import { DialogErrorLine, FormRow, ONE_LINE_SX, OneLine, useDialogAction } from './dialogParts'
import GuestPreviewLines, { type PreviewGuestLine } from './GuestPreviewLines'
import { useMicrosegWrite } from './microsegAccess'
import { useMembershipPreview, type ClusterGuestRef } from './useMembershipPreview'

/** More guests than this entering a zone that is enforced is worth a warning before the rule is saved. */
export const ENFORCED_ENTRY_WARNING = 20

type Props = {
  open: boolean
  /** The connection the policy is written through. */
  connectionId: string
  policy: MicrosegPolicy
  /** The rule to edit, or null for a new one (it goes last). */
  assignment: MicrosegAssignment | null
  /** The clusters sharing the policy: the preview and its warning add up every one; the connection alone when absent. */
  clusterIds?: string[]
  /** The name of a cluster, shown on each guest of the preview of a shared policy. */
  clusterName?: (id: string) => string
  /** Re-reads the draft: after a save, and on a failure (a VERSION_CONFLICT included). */
  reloadPolicy: () => Promise<unknown>
  onClose: () => void
}

/**
 * Creates or edits an assignment rule: the zone, the criteria and a comment, each on one line, with a live preview from
 * the orchestrator ("N guests match, M change zone", then the guests themselves: those it places, from which zone, those
 * an edit takes out of the zone and those it cannot judge yet) and a warning when more than 20 guests enter a zone that is
 * enforced. Without the right to write, the rule is shown and there is no Save button.
 */
export default function AssignmentRuleDialog({ open, connectionId, policy, assignment, clusterIds, clusterName, reloadPolicy, onClose }: Props) {
  const t = useTranslations('microsegPilot.rules')
  const tc = useTranslations('common')
  const { canWrite, hint } = useMicrosegWrite()
  const { busy, error, run } = useDialogAction()
  const zones = policy.zones
  const [zoneId, setZoneId] = useState(() => assignment?.zone_id ?? zones[0]?.id ?? '')
  const [criteria, setCriteria] = useState<Criterion[]>(() => (assignment ? assignment.match.map(c => ({ ...c })) : [emptyCriterion()]))
  const [comment, setComment] = useState(assignment?.comment ?? '')
  const tagPrefix = policy.policy.tag_prefix

  const valid = criteriaValid(criteria, tagPrefix) && zoneId !== ''
  const preview = useMembershipPreview(clusterIds ?? [connectionId], open && valid, { match: criteria, zone_id: zoneId, ...(assignment ? { assignment_id: assignment.id, position: assignment.position } : {}) })
  const zone = useMemo(() => zones.find(z => z.id === zoneId), [zones, zoneId])

  // The guests of the preview, by name: those the rule places (and from which zone they come), those an edit takes out
  // of the zone, and those it cannot judge yet.
  const lists = useMemo(() => {
    if (preview.status !== 'ready' || !preview.preview.computed) return null
    const nameOf = (id: string) => zones.find(z => z.id === id)?.name ?? id
    const keyOf = (r: ClusterGuestRef) => clusterGuestId(r.connection_id, r.type, r.vmid)
    const moves = new Map(preview.preview.moves.map(m => [clusterGuestId(m.connection_id, m.ref.type, m.ref.vmid), m]))
    const line = (r: ClusterGuestRef, note?: string): PreviewGuestLine => ({ key: keyOf(r), cluster: r.connection_id, name: r.name, vmid: r.vmid, node: r.node, note })
    const byName = (a: PreviewGuestLine, b: PreviewGuestLine) => a.name.localeCompare(b.name) || a.vmid - b.vmid
    const matches = preview.preview.matches.map(r => {
      const move = moves.get(keyOf(r))
      if (!move || move.to_zone_id !== zoneId) return line(r)
      return line(r, move.from_zone_id ? t('preview.from', { zone: nameOf(move.from_zone_id) }) : t('preview.fromNone'))
    }).sort(byName)
    const leaving = preview.preview.moves.filter(m => m.to_zone_id !== zoneId)
      .map(m => line({ ...m.ref, connection_id: m.connection_id }, m.to_zone_id ? t('preview.to', { zone: nameOf(m.to_zone_id) }) : t('preview.toNone'))).sort(byName)
    return { matches, leaving, deferred: preview.preview.deferred.map(r => line(r)).sort(byName) }
  }, [preview, zones, zoneId, t])
  const lineCluster = (clusterIds?.length ?? 1) > 1 ? (id: string) => clusterName?.(id) ?? id : undefined

  const entering = preview.status === 'ready' ? preview.preview.moves.filter(m => m.to_zone_id === zoneId).length : 0
  const warn = zone?.state === 'enforce' && entering > ENFORCED_ENTRY_WARNING

  const save = async () => {
    if (!valid || !canWrite) return
    const ok = await run(async () => {
      try {
        await microsegApi(connectionId).saveAssignment({ ...(assignment ? { id: assignment.id } : {}), version: policy.version, zone_id: zoneId, match: criteria, comment: comment.trim() })
      } catch (e) {
        await reloadPolicy().catch(() => undefined)
        throw e
      }
      await reloadPolicy().catch(() => undefined)
    })
    if (ok) onClose()
  }

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth='md' fullWidth aria-labelledby='microseg-rule-title'>
      <DialogTitle id='microseg-rule-title' sx={ONE_LINE_SX}>{assignment ? t('dialog.titleEdit') : t('dialog.titleNew')}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
          <FormRow label={t('dialog.zone')}>
            {zones.length === 0 ? <OneLine text={t('dialog.noZones')} /> : (
              <FormControl size='small' fullWidth disabled={!canWrite || busy}>
                <Select value={zoneId} onChange={e => setZoneId(e.target.value)} inputProps={{ 'aria-label': t('dialog.zone') }} sx={SMALL_SELECT_SX}>
                  {zones.map(z => (
                    <MenuItem key={z.id} value={z.id}>
                      <Box component='span' sx={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', bgcolor: z.color || 'divider', mr: 1, flexShrink: 0 }} />
                      {z.name}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            )}
          </FormRow>
          <FormRow label={t('dialog.criteria')}>
            <Box sx={{ width: '100%', py: 0.5 }}>
              <CriteriaEditor value={criteria} onChange={setCriteria} tagPrefix={tagPrefix} disabled={!canWrite || busy} />
            </Box>
          </FormRow>
          <FormRow label={t('dialog.comment')} htmlFor='microseg-rule-comment'>
            <TextField
              id='microseg-rule-comment'
              size='small'
              fullWidth
              value={comment}
              onChange={e => setComment(e.target.value)}
              placeholder={t('dialog.commentPlaceholder')}
              disabled={!canWrite || busy}
            />
          </FormRow>
          <Box aria-live='polite' data-testid='rule-preview' sx={{ minHeight: 24 }}>
            {preview.status === 'incomplete' && <OneLine text={t('preview.incomplete')} />}
            {preview.status === 'loading' && <OneLine text={t('preview.loading')} />}
            {preview.status === 'failed' && <OneLine text={t('preview.failed')} color='error.main' />}
            {preview.status === 'ready' && !preview.preview.computed && <OneLine text={t('preview.notComputed')} />}
            {preview.status === 'ready' && preview.preview.computed && (
              <>
                {preview.preview.missing.length > 0 && <OneLine text={t('preview.partial', { answered: preview.preview.answered, total: preview.preview.total })} color='warning.main' />}
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                  <GuestPreviewLines
                    testId='rule-matches'
                    title={t('preview.result', { matches: preview.preview.matches.length, moves: preview.preview.moves.length })}
                    lines={lists?.matches ?? []}
                    empty={t('preview.none')}
                    clusterName={lineCluster}
                  />
                  {(lists?.leaving.length ?? 0) > 0 && <GuestPreviewLines testId='rule-leaving' title={t('preview.leaving', { count: lists?.leaving.length ?? 0 })} lines={lists?.leaving ?? []} empty='' clusterName={lineCluster} />}
                  {preview.preview.deferred.length > 0 && <GuestPreviewLines testId='rule-deferred' title={t('preview.deferred', { count: preview.preview.deferred.length })} lines={lists?.deferred ?? []} empty='' clusterName={lineCluster} />}
                </Box>
              </>
            )}
            {preview.status === 'ready' && preview.preview.selfUnknown && <OneLine text={t('preview.selfUnknown')} color='warning.main' />}
          </Box>
          {warn && (
            <Alert severity='warning' sx={{ '& .MuiAlert-message': { minWidth: 0, overflow: 'hidden' } }}>
              <Typography variant='body2' noWrap title={t('preview.warning', { count: entering, zone: zone?.name ?? '' })}>{t('preview.warning', { count: entering, zone: zone?.name ?? '' })}</Typography>
            </Alert>
          )}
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
