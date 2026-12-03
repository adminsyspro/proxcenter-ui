'use client'

// The two balance figures of a DRS cluster card: the load spread the engine
// measured, and, when nothing can move, the reason. Both read the balancing
// domains of /drs/status through clusterBalance.ts.

import Box from '@mui/material/Box'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'
import { alpha, useTheme } from '@mui/material/styles'
import { useTranslations } from 'next-intl'

import { spreadTone, type ClusterSpread, type ClusterStall } from './clusterBalance'

/** Width of the spread slot, kept when there is no figure so the cards line up. */
const SLOT_WIDTH = 64

export function LoadSpreadChip({ spread, threshold }: { spread: ClusterSpread | null; threshold: number }) {
  const theme = useTheme()
  const t = useTranslations()

  if (!spread) return <Box sx={{ width: SLOT_WIDTH }} data-testid='load-spread-empty' />

  const tone = spreadTone(spread.spread, threshold)
  const value = spread.spread.toFixed(1)

  return (
    <Tooltip
      title={t(spread.domains > 1 ? 'drsPage.loadSpreadTooltipDomains' : 'drsPage.loadSpreadTooltip', {
        spread: value,
        threshold,
        domains: spread.domains
      })}
      disableInteractive
    >
      <Box
        data-testid='load-spread'
        data-tone={tone}
        sx={{
          width: SLOT_WIDTH,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 0.5,
          py: 0.5,
          borderRadius: 1,
          bgcolor: alpha(theme.palette[tone].main, 0.1),
          cursor: 'help'
        }}
      >
        <i className='ri-arrow-left-right-line' style={{ fontSize: 16, color: theme.palette[tone].main }} />
        <Typography
          variant='caption'
          sx={{ fontWeight: 600, color: `${tone}.main`, lineHeight: 1.2, fontVariantNumeric: 'tabular-nums' }}
        >
          {value}
        </Typography>
      </Box>
    </Tooltip>
  )
}

/** One line under the cluster name: which nodes cannot give anything away, and why. */
export function StallNote({ stall }: { stall: ClusterStall | null }) {
  const theme = useTheme()
  const t = useTranslations()

  if (!stall) return null

  const text = t('drsPage.stallSummary', {
    nodes: stall.sourceNodes.join(', '),
    reasons: stall.reasons.map(r => t(`drsPage.${r.key}`, { count: r.count })).join(', ')
  })

  return (
    <Tooltip title={text} arrow disableInteractive>
      <Typography
        variant='caption'
        noWrap
        data-testid='stall-note'
        sx={{ display: 'flex', alignItems: 'center', gap: 0.5, color: 'text.secondary', maxWidth: { xs: 280, md: 560 } }}
      >
        <i className='ri-information-line' style={{ fontSize: 14, color: theme.palette.warning.main, flexShrink: 0 }} />
        <Box component='span' sx={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {text}
        </Box>
      </Typography>
    </Tooltip>
  )
}
