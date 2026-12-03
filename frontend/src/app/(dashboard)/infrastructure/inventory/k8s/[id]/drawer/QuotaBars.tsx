'use client'
import { Box, LinearProgress, Typography } from '@mui/material'
import type { DetailBar } from '@/lib/k8s/types'

/** Green under 80 %, orange from 80 %, red when the quota is used up. */
export function barColor(ratio: number): 'success' | 'warning' | 'error' {
  if (ratio >= 1) return 'error'
  if (ratio >= 0.8) return 'warning'
  return 'success'
}

/** The resources of a quota: what is used out of the limit, one bar each. */
export function QuotaBars({ bars }: { bars: DetailBar[] }) {
  return (
    <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
      {bars.map(b => (
        <Box component="li" key={b.label}>
          <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1 }}>
            <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0, fontSize: '0.8rem' }} title={b.label}>{b.label}</Typography>
            <Typography variant="caption" color="text.secondary" sx={{ flexShrink: 0 }}>{`${b.used} / ${b.hard}`}</Typography>
          </Box>
          {b.ratio !== null && (
            <LinearProgress
              variant="determinate"
              color={barColor(b.ratio)}
              value={Math.min(100, Math.round(b.ratio * 100))}
              aria-label={b.label}
              sx={{ height: 6, borderRadius: 3, mt: 0.25, bgcolor: 'action.hover' }}
            />
          )}
        </Box>
      ))}
    </Box>
  )
}
