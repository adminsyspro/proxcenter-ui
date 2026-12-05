'use client'

import { Box, Paper } from '@mui/material'
import { alpha } from '@mui/material/styles'

import { SNAP_LAYOUTS, flyoutCells, zoneRect, type Rect, type SnapHit } from '@/lib/console/snapLayouts'

/** Inner margin of a layout cell, around its zones. */
const CELL_PAD = 4

/**
 * Where a dragged console window would land: the zone, drawn under the
 * window (same stacking rank, earlier in the page). Theme surfaces, the
 * accent color only on what the pointer selects.
 */
export function SnapPreview({ target, rank }: { target: Rect; rank: number }) {
  return (
    <Box
      data-testid='console-snap-preview'
      aria-hidden
      sx={theme => ({
        position: 'absolute', left: target.x, top: target.y, width: target.w, height: target.h, zIndex: rank, pointerEvents: 'none',
        borderRadius: 1, border: `2px solid ${alpha(theme.palette.primary.main, 0.6)}`, bgcolor: alpha(theme.palette.primary.main, 0.12),
        transition: 'left 120ms ease, top 120ms ease, width 120ms ease, height 120ms ease',
        '@media (prefers-reduced-motion: reduce)': { transition: 'none' },
      })}
    />
  )
}

/** The row of layouts shown while a window is dragged near the top. */
export function SnapLayouts({ hit, area }: { hit: SnapHit; area: Rect }) {
  const cells = flyoutCells(area)
  const first = cells[0]
  const last = cells[cells.length - 1]
  const pad = 8

  return (
    <Paper
      data-testid='console-snap-layouts'
      aria-hidden
      elevation={8}
      sx={{
        position: 'absolute', left: first.x - pad, top: first.y - pad, width: last.x + last.w - first.x + 2 * pad, height: first.h + 2 * pad,
        zIndex: 10_000, pointerEvents: 'none', border: '1px solid', borderColor: 'divider', bgcolor: 'background.paper',
      }}
    >
      {cells.map((cell, i) => (
        <Box key={i} sx={{ position: 'absolute', left: cell.x - first.x + pad, top: pad, width: cell.w, height: cell.h }}>
          {SNAP_LAYOUTS[i].map((z, j) => {
            const r = zoneRect(z, { x: CELL_PAD, y: CELL_PAD, w: cell.w - 2 * CELL_PAD, h: cell.h - 2 * CELL_PAD })
            const on = hit.layout === i && hit.zone === j

            return (
              <Box
                key={j}
                sx={theme => ({
                  position: 'absolute', left: r.x + 1, top: r.y + 1, width: r.w - 2, height: r.h - 2, borderRadius: 0.5,
                  border: '1px solid', borderColor: on ? 'primary.main' : 'divider',
                  bgcolor: on ? alpha(theme.palette.primary.main, 0.5) : 'action.hover',
                })}
              />
            )
          })}
        </Box>
      ))}
    </Paper>
  )
}
