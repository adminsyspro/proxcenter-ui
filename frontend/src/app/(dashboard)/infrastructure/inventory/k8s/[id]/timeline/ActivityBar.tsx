'use client'
import { useRef, useState } from 'react'
import { Box, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { Slot } from '@/lib/k8s/timeline/model'

const HEIGHT = 48

/**
 * How busy each slot of the period is (problems on top), and the span the
 * history keeps: a click keeps one slot, a drag keeps several.
 */
export function ActivityBar({ slots, since, bucketMs, picked, onPick, format, ticks = 4, inset = 0, coveredFrom }: {
  slots: Slot[]
  since: number
  bucketMs: number
  /** First and last slot kept, inclusive. */
  picked: [number, number] | null
  onPick: (range: [number, number]) => void
  format: (ms: number) => string
  /** Intervals of the time axis. */
  ticks?: number
  /** Room left of the bar, to line it up with the timeline's lines. */
  inset?: number
  /** When the period was cut, the time its oldest entry was seen: slots before it are not covered. */
  coveredFrom?: number
}) {
  const t = useTranslations('kubernetes.history')
  const track = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<[number, number] | null>(null)
  const max = Math.max(1, ...slots.map(s => s.total))
  const shown = drag ?? picked
  const lo = shown ? Math.min(...shown) : -1
  const hi = shown ? Math.max(...shown) : -1

  const slotAt = (clientX: number): number => {
    const r = track.current!.getBoundingClientRect()
    const x = Math.min(Math.max(clientX - r.left, 0), r.width - 1)
    return Math.floor((x / r.width) * slots.length)
  }
  /** Ends a drag where the pointer is now: the last move may not be drawn yet. */
  const finish = (clientX: number) => {
    if (drag) {
      const end = slotAt(clientX)
      onPick([Math.min(drag[0], end), Math.max(drag[0], end)])
    }
    setDrag(null)
  }

  return (
    <Box sx={{ pl: `${inset}px` }}>
      <Box
        ref={track}
        role="group"
        aria-label={t('density')}
        data-testid="activity-bar"
        onPointerDown={e => {
          if (e.button !== 0) return
          // A finger or a pen keeps sending moves to the bar while it drags.
          e.currentTarget.setPointerCapture?.(e.pointerId)
          const s = slotAt(e.clientX)
          setDrag([s, s])
        }}
        onPointerMove={e => { if (drag) setDrag([drag[0], slotAt(e.clientX)]) }}
        onPointerUp={e => finish(e.clientX)}
        onPointerLeave={e => finish(e.clientX)}
        sx={{ display: 'flex', alignItems: 'flex-end', height: HEIGHT, gap: '2px', userSelect: 'none', cursor: 'crosshair', borderBottom: '1px solid', borderColor: 'divider' }}
      >
        {slots.map((s, i) => {
          const start = since + i * bucketMs
          const inSpan = i >= lo && i <= hi
          const uncovered = coveredFrom !== undefined && start + bucketMs <= coveredFrom
          return (
            <Box
              key={start}
              component="button"
              type="button"
              aria-label={t('slot', { time: format(start), total: s.total, problems: s.problems })}
              title={t('slot', { time: format(start), total: s.total, problems: s.problems })}
              onClick={e => { if (e.detail === 0) onPick([i, i]) }}
              sx={{
                flex: 1, minWidth: 0, height: '100%', p: 0, border: 0, cursor: 'inherit', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
                bgcolor: inSpan ? 'action.selected' : 'transparent', borderRadius: '2px 2px 0 0', opacity: uncovered ? 0.35 : 1,
                '&:hover': { bgcolor: inSpan ? 'action.selected' : 'action.hover' },
                '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' },
              }}
            >
              {s.problems > 0 && <Box sx={{ height: `${(s.problems / max) * 100}%`, bgcolor: 'warning.main', opacity: 0.85 }} />}
              {s.total > s.problems && <Box sx={{ height: `${((s.total - s.problems) / max) * 100}%`, bgcolor: 'text.disabled' }} />}
            </Box>
          )
        })}
      </Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 0.5 }}>
        {Array.from({ length: ticks + 1 }, (_, i) => since + (i / ticks) * slots.length * bucketMs).map(ms => (
          <Typography key={ms} variant="caption" sx={{ color: 'text.secondary' }}>{format(ms)}</Typography>
        ))}
      </Box>
    </Box>
  )
}
