'use client'
import { forwardRef, useMemo, useState } from 'react'
import { Box, ButtonBase, Pagination, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { kindName, type Lane, type LaneGroup, type Mark } from '@/lib/k8s/timeline/model'
import { KindIcon } from '../KindIcon'
import { useEntryText } from './useEntryText'

/** Width of the column naming each line; the activity bar above starts after it. */
export const LANE_LABEL_WIDTH = 260
const ROWS_PER_PAGE = 30
const MARK = 11
const TOOLTIP_LINES = 6

const COLOR: Record<Mark['severity'], string> = { normal: 'text.secondary', warning: 'warning.main', error: 'error.main' }
/** Event round, rollout diamond, ProxCenter action square. */
const RADIUS: Record<Mark['source'], string> = { event: '50%', rollout: '1px', action: '2px' }

type Row = { type: 'group'; group: LaneGroup } | { type: 'lane'; lane: Lane }

/** A mark; forwards its ref and props so a tooltip anchors on it. */
const MarkDot = forwardRef<HTMLDivElement, { mark: Mark; slots: number; label: string }>(function MarkDot({ mark, slots, label, ...rest }, ref) {
  const many = mark.count > 1
  return (
    <Box
      ref={ref}
      {...rest}
      role="img"
      aria-label={label}
      sx={{
        position: 'absolute', top: '50%', left: `${((mark.bucket + 0.5) / slots) * 100}%`,
        transform: `translate(-50%, -50%)${mark.source === 'rollout' ? ' rotate(45deg)' : ''}`,
        minWidth: MARK, height: MARK, px: many && mark.source !== 'rollout' ? '3px' : 0,
        borderRadius: many && mark.source === 'event' ? MARK : RADIUS[mark.source],
        bgcolor: COLOR[mark.severity], color: 'background.paper',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 9, fontWeight: 700, lineHeight: 1,
        boxShadow: theme => `0 0 0 2px ${theme.palette.background.paper}`,
      }}
    >
      {many && mark.source !== 'rollout' ? mark.count : null}
    </Box>
  )
})

/** One line per resource, grouped by namespace, each event, rollout and action at its time. */
export function TimelineLanes({ groups, slots, gridLines, onOpen }: {
  groups: LaneGroup[]
  slots: number
  /** Vertical lines across the lines, at the ticks of the activity bar's axis. */
  gridLines: number
  onOpen?: (lane: Lane) => void
}) {
  const t = useTranslations('kubernetes.history')
  const text = useEntryText()
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const [page, setPage] = useState(1)

  const rows = useMemo<Row[]>(() => groups.flatMap(g => [
    { type: 'group' as const, group: g },
    ...(folded.has(g.namespace) ? [] : g.lanes.map(lane => ({ type: 'lane' as const, lane }))),
  ]), [groups, folded])
  const pages = Math.max(1, Math.ceil(rows.length / ROWS_PER_PAGE))
  const current = Math.min(page, pages)
  const shown = rows.slice((current - 1) * ROWS_PER_PAGE, current * ROWS_PER_PAGE)

  const grid = (theme: { palette: { divider: string } }) =>
    `repeating-linear-gradient(to right, ${theme.palette.divider} 0 1px, transparent 1px ${100 / gridLines}%)`

  const toggle = (ns: string) => setFolded(prev => {
    const next = new Set(prev)
    if (next.has(ns)) next.delete(ns)
    else next.add(ns)
    return next
  })

  const markLabel = (m: Mark): string => {
    const lines = m.entries.slice(0, TOOLTIP_LINES).map(text)
    if (m.entries.length > TOOLTIP_LINES) lines.push(t('more', { count: m.entries.length - TOOLTIP_LINES }))
    return lines.join('\n')
  }

  return (
    <Box>
      <Box role="list" aria-label={t('resources')}>
        {shown.map(row => {
          if (row.type === 'group') {
            const ns = row.group.namespace
            const open = !folded.has(ns)
            return (
              <Box role="listitem" key={`g:${ns}`} sx={{ display: 'flex', alignItems: 'center', gap: 0.75, py: 0.5, mt: 0.5, borderBottom: '1px solid', borderColor: 'divider' }}>
                <ButtonBase onClick={() => toggle(ns)} aria-expanded={open} sx={{ display: 'flex', alignItems: 'center', gap: 0.75, borderRadius: 1, px: 0.5, '&:hover': { color: 'primary.main' } }}>
                  <Box component="i" className={open ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} sx={{ fontSize: 16 }} />
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>{ns || t('clusterWide')}</Typography>
                </ButtonBase>
                <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('groupCount', { count: row.group.lanes.length })}</Typography>
              </Box>
            )
          }
          const { lane } = row
          const kd = kindByApiKind(lane.kind)
          const name = lane.name || (lane.kind === 'cluster' ? t('thisCluster') : lane.kind)
          const kindLabel = kindName(lane.kind)
          return (
            <Box role="listitem" key={lane.key} sx={{ display: 'flex', alignItems: 'center', minHeight: 28, borderBottom: '1px solid', borderColor: 'divider', '&:hover': { bgcolor: 'action.hover' } }}>
              <Box sx={{ width: LANE_LABEL_WIDTH, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 0.75, pl: 3, pr: 1, minWidth: 0 }}>
                <Box title={kindLabel} sx={{ display: 'flex', flexShrink: 0, color: 'text.secondary' }}>
                  <KindIcon icon={kd?.icon ?? 'ri-ship-2-line'} iconImg={kd?.iconImg} size={15} />
                </Box>
                {kd && onOpen
                  ? <ButtonBase onClick={() => onOpen(lane)} title={name} sx={{ minWidth: 0, flexShrink: 1, justifyContent: 'flex-start', borderRadius: 1, '&:hover': { color: 'primary.main' } }}>
                      <Typography noWrap variant="body2" sx={{ fontWeight: 600 }}>{name}</Typography>
                    </ButtonBase>
                  : <Typography noWrap variant="body2" title={name} sx={{ fontWeight: 600, minWidth: 0, flexShrink: 1 }}>{name}</Typography>}
                {lane.kind !== 'cluster' && <Typography noWrap variant="caption" sx={{ color: 'text.secondary', flexShrink: 0 }}>{kindLabel}</Typography>}
              </Box>
              <Box sx={{ flex: 1, position: 'relative', alignSelf: 'stretch', backgroundImage: grid }}>
                {lane.runs.map(r => (
                  <Box
                    key={`run:${r.from}/${r.to}/${r.severity}`}
                    data-run=""
                    aria-hidden
                    sx={{
                      position: 'absolute', top: '50%', height: 2, transform: 'translateY(-50%)', borderRadius: 1,
                      left: `${((r.from + 0.5) / slots) * 100}%`, width: `${((r.to - r.from) / slots) * 100}%`,
                      bgcolor: COLOR[r.severity], opacity: 0.45,
                    }}
                  />
                ))}
                {lane.marks.map(m => (
                  <Tooltip key={`${m.bucket}/${m.source}`} title={<Box sx={{ whiteSpace: 'pre-line' }}>{markLabel(m)}</Box>} placement="top" arrow describeChild>
                    <MarkDot mark={m} slots={slots} label={markLabel(m)} />
                  </Tooltip>
                ))}
              </Box>
            </Box>
          )
        })}
      </Box>
      {pages > 1 && (
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: 1 }}>
          <Pagination size="small" count={pages} page={current} onChange={(_, p) => setPage(p)} />
        </Box>
      )}
    </Box>
  )
}
