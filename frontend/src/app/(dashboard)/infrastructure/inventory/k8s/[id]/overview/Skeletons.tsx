'use client'
import { Box, Skeleton } from '@mui/material'
import { HEIGHT_RATIO, HEX } from './Honeycomb'

/** Grey rows in the shape of a list row (icon, name, detail) while the list loads. */
export function SkeletonRows({ rows = 3 }: { rows?: number }) {
  return (
    <Box aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <Box key={i} sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.5, px: 0.75 }}>
          <Skeleton variant="circular" width={15} height={15} sx={{ flexShrink: 0 }} />
          <Skeleton variant="text" sx={{ width: '35%', fontSize: '0.875rem' }} />
          <Skeleton variant="text" sx={{ width: '20%', fontSize: '0.75rem' }} />
        </Box>
      ))}
    </Box>
  )
}

/** Grey hexagons in the shape of a honeycomb while its cells load. */
export function HoneycombSkeleton({ cells = 3 }: { cells?: number }) {
  return (
    <Box aria-busy="true" sx={{ display: 'flex', gap: 0.5 }}>
      {Array.from({ length: cells }, (_, i) => (
        <Skeleton key={i} variant="rectangular" width={34} height={34 * HEIGHT_RATIO} sx={{ clipPath: HEX, flexShrink: 0 }} />
      ))}
    </Box>
  )
}
