'use client'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Box, Tooltip } from '@mui/material'
import type { Cell, Tone } from '@/lib/k8s/overview/honeycomb'

export const TONE_COLOR: Record<Tone, string> = { ok: '#4caf50', warn: '#ff9800', bad: '#f44336', unknown: '#9e9e9e' }
export const TONE_ICON: Record<Tone, string> = { ok: 'ri-check-line', warn: 'ri-alert-line', bad: 'ri-close-line', unknown: 'ri-question-mark' }

const GAP = 4
/** Pointy-top hexagon: 2/sqrt(3) as high as it is wide; rows overlap by a quarter. */
export const HEIGHT_RATIO = 1.1547
export const HEX = 'polygon(50% 0, 100% 25%, 100% 75%, 50% 100%, 0 75%, 0 25%)'

/** Cells laid out as a honeycomb that wraps to the width it is given. */
export function Honeycomb({ cells, labelOf, tooltipOf, onOpen }: {
  cells: Cell[]
  /** Accessible name of a cell. */
  labelOf: (c: Cell) => string
  tooltipOf: (c: Cell) => ReactNode
  onOpen?: (c: Cell) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(entries => setWidth(entries[0]?.contentRect.width ?? 0))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const size = cells.length > 60 ? 22 : 34
  const h = size * HEIGHT_RATIO
  const step = size + GAP
  // Before the first measure (and in tests) everything sits on one row.
  const cols = width > 0 ? Math.max(1, Math.floor((width - step / 2) / step)) : Math.max(1, cells.length)
  const rows = Math.ceil(cells.length / cols)
  const height = rows > 0 ? (rows - 1) * (h * 0.75 + GAP) + h : 0

  return (
    <Box ref={ref} sx={{ position: 'relative', width: '100%', height }}>
      {cells.map((c, i) => {
        const row = Math.floor(i / cols)
        const col = i % cols
        const open = onOpen ? () => onOpen(c) : undefined
        return (
          <Tooltip key={c.id} title={tooltipOf(c)} arrow disableInteractive>
            <Box
              role={open ? 'button' : 'img'}
              tabIndex={open ? 0 : undefined}
              aria-label={labelOf(c)}
              onClick={open}
              onKeyDown={e => { if (open && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open() } }}
              sx={{
                position: 'absolute',
                left: col * step + (row % 2 ? step / 2 : 0),
                top: row * (h * 0.75 + GAP),
                width: size, height: h,
                clipPath: HEX,
                bgcolor: 'transparent',
                cursor: open ? 'pointer' : 'default',
                outline: 'none',
                // Orange ring on hover and focus only, the app's selection colour.
                '&:hover, &:focus-visible': { bgcolor: 'primary.main' },
              }}
            >
              <Box sx={{
                position: 'absolute', inset: 2, clipPath: HEX, bgcolor: TONE_COLOR[c.tone],
                display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff',
              }}>
                <Box component="i" className={TONE_ICON[c.tone]} sx={{ fontSize: size * 0.45 }} />
              </Box>
            </Box>
          </Tooltip>
        )
      })}
    </Box>
  )
}
