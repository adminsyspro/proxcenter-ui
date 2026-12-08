'use client'
import { useMemo, useState } from 'react'
import { Box, ButtonBase, Collapse, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { diffLines, unifiedHunks } from '@/lib/k8s/yamlDiff'
import { UnifiedDiff } from '../UnifiedDiff'

export interface ApplyResult {
  apiVersion: string
  kind: string
  namespace?: string
  name: string
  action: 'create' | 'update' | 'unchanged' | 'failed'
  before?: string
  after?: string
  error?: string
  message?: string
  pendingNamespace?: boolean
}

type Action = ApplyResult['action']
const ORDER: Action[] = ['create', 'update', 'unchanged', 'failed']
const LOOK: Record<Action, { icon: string; color: string }> = {
  create: { icon: 'ri-add-circle-line', color: 'success.main' },
  update: { icon: 'ri-edit-circle-line', color: 'info.main' },
  unchanged: { icon: 'ri-checkbox-blank-circle-line', color: 'text.disabled' },
  failed: { icon: 'ri-close-circle-line', color: 'error.main' },
}
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
/** Action, kind, name, namespace, changes, state: the same columns on every row and the header. */
const COLUMNS = '22px 150px minmax(0, 1.4fr) minmax(0, 1fr) 84px 104px'

function Row({ r, done, open: openFirst }: { r: ApplyResult; done: boolean; open: boolean }) {
  const t = useTranslations('kubernetes.yaml')
  const [open, setOpen] = useState(openFirst)
  const diff = useMemo(() => (r.action === 'update' && r.before !== undefined && r.after !== undefined ? unifiedHunks(diffLines(r.before, r.after).rows) : null), [r])
  const look = LOOK[r.action]
  const note = r.action === 'failed'
    ? (r.error === 'conflict' ? t('conflict') : r.message || t(`error.${r.error ?? 'generic'}`))
    : r.pendingNamespace && !done ? t('pendingNamespace', { namespace: r.namespace ?? '' }) : null
  return (
    <Box data-testid="apply-result" data-action={r.action} sx={{ borderTop: 1, borderColor: 'divider' }}>
      <Box sx={{ display: 'grid', gridTemplateColumns: COLUMNS, alignItems: 'center', columnGap: 1.5, px: 1.5, minHeight: 40 }}>
        <Box component="i" className={look.icon} aria-hidden sx={{ color: look.color, fontSize: 18, lineHeight: 1 }} />
        <Typography variant="body2" color="text.secondary" noWrap>{r.kind}</Typography>
        <Typography variant="body2" noWrap sx={{ fontWeight: 600 }} title={r.name}>{r.name}</Typography>
        <Typography variant="body2" color="text.secondary" noWrap title={r.namespace}>{r.namespace ?? ''}</Typography>
        <Box>
          {diff && (
            <ButtonBase
              onClick={() => setOpen(o => !o)}
              aria-expanded={open}
              aria-label={t('showChanges')}
              sx={{ gap: 0.75, px: 0.75, py: 0.25, borderRadius: 1, fontFamily: MONO, fontSize: '0.75rem', '&:hover, &:focus-visible': { bgcolor: 'action.hover' } }}
            >
              <Box component="span" sx={{ color: 'success.main', fontWeight: 600 }}>+{diff.added}</Box>
              <Box component="span" sx={{ color: 'error.main', fontWeight: 600 }}>−{diff.removed}</Box>
              <Box component="i" className={open ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} sx={{ color: 'text.secondary', fontSize: 16 }} />
            </ButtonBase>
          )}
        </Box>
        <Typography variant="body2" sx={{ color: look.color, textAlign: 'right' }} noWrap>{t(`${done ? 'done' : 'will'}.${r.action}`)}</Typography>
      </Box>
      {note && (
        <Box sx={{ display: 'grid', gridTemplateColumns: COLUMNS, columnGap: 1.5, px: 1.5, pb: 1, mt: -0.5 }}>
          <Typography variant="caption" sx={{ gridColumn: '2 / -1', color: r.action === 'failed' ? 'error.main' : 'text.secondary', overflowWrap: 'anywhere' }}>{note}</Typography>
        </Box>
      )}
      {diff && (
        <Collapse in={open} unmountOnExit>
          <Box sx={{ pl: 'calc(22px + 12px + 12px)', pr: 1.5, pb: 1.5 }}>
            <UnifiedDiff before={r.before ?? ''} after={r.after ?? ''} maxHeight="45vh" counts={false} />
          </Box>
        </Collapse>
      )}
    </Box>
  )
}

/**
 * What applying the YAML would do (dry run) or did: one line on the outcome,
 * the count per action, then one row per object with its diff or its refusal.
 */
export function ApplyReview({ results, done }: { results: ApplyResult[]; done: boolean }) {
  const t = useTranslations('kubernetes.yaml')
  const count = (a: Action) => results.filter(r => r.action === a).length
  const failed = count('failed') > 0
  const nothing = results.every(r => r.action === 'unchanged')
  const outcome = done
    ? { text: t(failed ? 'appliedPartly' : 'applied'), icon: failed ? 'ri-error-warning-line' : 'ri-checkbox-circle-line', color: failed ? 'warning.main' : 'success.main' }
    : failed
      ? { text: t('reviewFailed'), icon: 'ri-error-warning-line', color: 'error.main' }
      : nothing ? { text: t('reviewNothing'), icon: 'ri-information-line', color: 'text.secondary' } : null
  return (
    <Box data-testid="apply-review" sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2.5, flexWrap: 'wrap', minHeight: 32 }}>
        {outcome && (
          <Box role="status" sx={{ display: 'flex', alignItems: 'center', gap: 1, flex: 1, minWidth: 260, color: outcome.color }}>
            <Box component="i" className={outcome.icon} aria-hidden sx={{ fontSize: 18 }} />
            <Typography variant="body2" sx={{ color: 'inherit' }}>{outcome.text}</Typography>
          </Box>
        )}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          {ORDER.filter(a => count(a) > 0).map(a => (
            <Box key={a} data-testid={`apply-count-${a}`} sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
              <Box component="i" className={LOOK[a].icon} aria-hidden sx={{ color: LOOK[a].color, fontSize: 16 }} />
              <Typography variant="body2" sx={{ fontWeight: 600 }}>{count(a)}</Typography>
              <Typography variant="body2" color="text.secondary">{t(`${done ? 'done' : 'will'}.${a}`)}</Typography>
            </Box>
          ))}
        </Box>
      </Box>
      <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, overflow: 'hidden' }}>
        <Box sx={{ display: 'grid', gridTemplateColumns: COLUMNS, columnGap: 1.5, px: 1.5, py: 0.75, bgcolor: 'action.hover' }}>
          <span />
          <Typography variant="caption" color="text.secondary">{t('column.kind')}</Typography>
          <Typography variant="caption" color="text.secondary">{t('column.name')}</Typography>
          <Typography variant="caption" color="text.secondary">{t('column.namespace')}</Typography>
          <Typography variant="caption" color="text.secondary">{t('column.changes')}</Typography>
          <Typography variant="caption" color="text.secondary" sx={{ textAlign: 'right' }}>{t('column.state')}</Typography>
        </Box>
        <Box sx={{ maxHeight: '60vh', overflow: 'auto', '& > :first-of-type': { borderTop: 1, borderColor: 'divider' } }}>
          {results.map((r, i) => <Row key={`${r.kind}/${r.namespace ?? ''}/${r.name}/${i}`} r={r} done={done} open={results.length === 1} />)}
        </Box>
      </Box>
    </Box>
  )
}
