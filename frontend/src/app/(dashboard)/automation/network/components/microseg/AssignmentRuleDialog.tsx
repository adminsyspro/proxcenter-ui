'use client'

import { useEffect, useMemo, useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControl, MenuItem, Select, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { SMALL_SELECT_SX } from '@/components/settings/destinations/DestinationDialogParts'
import { microsegApi } from '@/lib/microseg/api'
import type { Criterion, MembershipPreview, MicrosegAssignment, MicrosegPolicy } from '@/lib/microseg/types'

import CriteriaEditor from './CriteriaEditor'
import { criteriaValid, emptyCriterion } from './criteriaModel'
import { DialogErrorLine, FormRow, ONE_LINE_SX, OneLine, useDialogAction } from './dialogParts'
import { useMicrosegWrite } from './microsegAccess'

/** The preview follows the draft of the rule after this pause: one request per burst of typing. */
export const PREVIEW_DEBOUNCE_MS = 400

/** More guests than this entering a zone that is enforced is worth a warning before the rule is saved. */
export const ENFORCED_ENTRY_WARNING = 20

type Props = {
  open: boolean
  /** The connection the policy is written through. */
  connectionId: string
  policy: MicrosegPolicy
  /** The rule to edit, or null for a new one (it goes last). */
  assignment: MicrosegAssignment | null
  /** Re-reads the draft: after a save, and on a failure (a VERSION_CONFLICT included). */
  reloadPolicy: () => Promise<unknown>
  onClose: () => void
}

type PreviewState =
  | { status: 'incomplete' }
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; preview: MembershipPreview }

/** The preview of a rule draft, asked of the orchestrator 400 ms after the last change; a slower answer never replaces a newer one. */
function useRulePreview(connectionId: string, enabled: boolean, match: Criterion[], zoneId: string, assignment: MicrosegAssignment | null): PreviewState {
  const key = JSON.stringify([match, zoneId, assignment?.id ?? '', assignment?.position ?? null])
  const [answer, setAnswer] = useState<{ key: string; state: PreviewState } | null>(null)
  useEffect(() => {
    if (!enabled) return undefined
    const controller = new AbortController()
    const timer = setTimeout(() => {
      microsegApi(connectionId)
        .previewMembership({ match, zone_id: zoneId, ...(assignment ? { assignment_id: assignment.id, position: assignment.position } : {}) }, controller.signal)
        .then(preview => { if (!controller.signal.aborted) setAnswer({ key, state: { status: 'ready', preview } }) })
        .catch(() => { if (!controller.signal.aborted) setAnswer({ key, state: { status: 'failed' } }) })
    }, PREVIEW_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
    // `key` stands for every input of the request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, connectionId])
  if (!enabled) return { status: 'incomplete' }
  // An answer to an older draft is not shown: the preview reads as loading until the current one answers.
  return answer?.key === key ? answer.state : { status: 'loading' }
}

/**
 * Creates or edits an assignment rule: the zone, the criteria and a comment, each on one line, with a live preview from
 * the orchestrator ("N guests match, M change zone") and a warning when more than 20 guests enter a zone that is
 * enforced. Without the right to write, the rule is shown and there is no Save button.
 */
export default function AssignmentRuleDialog({ open, connectionId, policy, assignment, reloadPolicy, onClose }: Props) {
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
  const preview = useRulePreview(connectionId, open && valid, criteria, zoneId, assignment)
  const zone = useMemo(() => zones.find(z => z.id === zoneId), [zones, zoneId])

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
                <Typography noWrap variant='body2'>{t('preview.result', { matches: preview.preview.matches.length, moves: preview.preview.moves.length })}</Typography>
                {preview.preview.deferred.length > 0 && <OneLine text={t('preview.deferred', { count: preview.preview.deferred.length })} />}
              </>
            )}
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
