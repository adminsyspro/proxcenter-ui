'use client'
import { Fragment, useMemo } from 'react'
import { Box, Typography } from '@mui/material'
import { alpha, useTheme } from '@mui/material/styles'
import { useTranslations } from 'next-intl'
import { diffLines, unifiedHunks, type UnifiedLine } from '@/lib/k8s/yamlDiff'

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
const COLUMNS = '44px 44px 18px minmax(0, 1fr)'
const SIGN: Record<UnifiedLine['type'], string> = { context: '', removed: '−', added: '+' }

/**
 * A diff as GitHub shows it: one column, removed lines in red with −, added
 * ones in green with +, the line numbers before and after, three lines of
 * context around each change, the unchanged rest folded.
 */
export function UnifiedDiff({ before, after, maxHeight = '50vh', counts = true }: {
  before: string
  after: string
  maxHeight?: string | number
  /** The +added −removed header; off where the caller already shows them. */
  counts?: boolean
}) {
  const t = useTranslations('kubernetes.diff')
  const theme = useTheme()
  const { hunks, hiddenAfter, added, removed } = useMemo(() => unifiedHunks(diffLines(before, after).rows), [before, after])
  const tint = (type: UnifiedLine['type'], strong: boolean) => {
    if (type === 'context') return 'transparent'
    const c = type === 'added' ? theme.palette.success.main : theme.palette.error.main
    return alpha(c, strong ? 0.22 : 0.12)
  }
  const fold = (count: number) => (
    <Box sx={{ gridColumn: '1 / -1', px: 1, py: 0.25, bgcolor: alpha(theme.palette.info.main, 0.08), color: 'text.secondary', fontFamily: MONO, fontSize: '0.72rem' }}>
      {t('folded', { count })}
    </Box>
  )
  return (
    <Box data-testid="unified-diff" sx={{ border: 1, borderColor: 'divider', borderRadius: 1, overflow: 'hidden' }}>
      {counts && <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1, py: 0.5, borderBottom: 1, borderColor: 'divider', bgcolor: 'action.hover' }}>
        <Typography variant="caption" sx={{ fontFamily: MONO, color: 'success.main', fontWeight: 600 }}>+{added}</Typography>
        <Typography variant="caption" sx={{ fontFamily: MONO, color: 'error.main', fontWeight: 600 }}>−{removed}</Typography>
      </Box>}
      <Box sx={{ maxHeight, overflow: 'auto' }}>
        <Box sx={{ display: 'grid', gridTemplateColumns: COLUMNS, fontFamily: MONO, fontSize: '0.75rem', lineHeight: 1.6, minWidth: 'max-content' }}>
          {hunks.map((h, i) => (
            <Fragment key={i}>
              {h.hiddenBefore > 0 && fold(h.hiddenBefore)}
              {h.lines.map((l, j) => (
                <Fragment key={j}>
                  <Box data-diff-line={l.type} sx={{ display: 'contents' }}>
                    <Box sx={{ px: 1, textAlign: 'right', color: 'text.disabled', bgcolor: tint(l.type, true), userSelect: 'none' }}>{l.oldNo ?? ''}</Box>
                    <Box sx={{ px: 1, textAlign: 'right', color: 'text.disabled', bgcolor: tint(l.type, true), userSelect: 'none' }}>{l.newNo ?? ''}</Box>
                    <Box sx={{ textAlign: 'center', bgcolor: tint(l.type, false), color: l.type === 'added' ? 'success.main' : 'error.main', userSelect: 'none' }}>{SIGN[l.type]}</Box>
                    <Box sx={{ pr: 2, bgcolor: tint(l.type, false), whiteSpace: 'pre' }}>{l.text || ' '}</Box>
                  </Box>
                </Fragment>
              ))}
            </Fragment>
          ))}
          {hiddenAfter > 0 && fold(hiddenAfter)}
        </Box>
      </Box>
    </Box>
  )
}
