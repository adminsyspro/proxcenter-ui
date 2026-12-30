'use client'
import { Box, Pagination, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import type { TimelineEntry } from '@/lib/k8s/server/timeline'
import { severityOf } from '@/lib/k8s/timeline/model'
import { KindIcon } from '../KindIcon'
import { useEntryText } from './useEntryText'

const SOURCE_ICON: Record<TimelineEntry['source'], string> = {
  event: 'ri-notification-3-line',
  rollout: 'ri-history-line',
  action: 'ri-user-settings-line',
}
const COLOR = { normal: 'text.secondary', warning: 'warning.main', error: 'error.main' } as const

/** The entries newest first, one line each, a page at a time. */
export function HistoryList({ entries, page, pageSize, onPage, onOpen }: {
  entries: TimelineEntry[]
  page: number
  pageSize: number
  onPage: (page: number) => void
  onOpen?: (e: TimelineEntry) => void
}) {
  const t = useTranslations('kubernetes.history')
  const tKind = useTranslations('kubernetes.explorer.kind')
  const text = useEntryText()
  const pages = Math.max(1, Math.ceil(entries.length / pageSize))
  // A page asked before the entries shrank shows the last one.
  const current = Math.min(page, pages)
  const shown = entries.slice((current - 1) * pageSize, current * pageSize)

  return (
    <>
      <Box>
        {shown.map((e, idx) => {
          const kd = kindByApiKind(e.kind)
          const clickable = !!kd && !!onOpen
          const line = text(e)
          return (
            <Box
              key={`${e.at}-${idx}`}
              role={clickable ? 'button' : undefined}
              tabIndex={clickable ? 0 : undefined}
              onClick={() => { if (clickable) onOpen!(e) }}
              onKeyDown={ev => { if (clickable && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); onOpen!(e) } }}
              sx={{
                display: 'flex', alignItems: 'center', gap: 1, py: 0.6, px: 0.75, borderRadius: 1, minWidth: 0,
                borderBottom: '1px solid', borderColor: 'divider',
                cursor: clickable ? 'pointer' : 'default',
                '&:hover, &:focus-visible': clickable ? { bgcolor: 'action.hover', outline: 'none' } : undefined,
              }}
            >
              <Typography variant="caption" sx={{ color: 'text.secondary', width: 44, flexShrink: 0, textAlign: 'right' }} title={e.at}>
                {relativeAge(e.at)}
              </Typography>
              <Box component="i" className={SOURCE_ICON[e.source]} title={t(`filter.${e.source}`)} sx={{ fontSize: 16, flexShrink: 0, color: COLOR[severityOf(e)] }} />
              <Box title={kd ? tKind(kd.apiKind) : e.kind} sx={{ display: 'flex', flexShrink: 0, color: 'text.secondary' }}>
                <KindIcon icon={kd?.icon ?? 'ri-ship-2-line'} iconImg={kd?.iconImg} size={15} />
              </Box>
              <Typography noWrap sx={{ fontWeight: 600, fontSize: '0.875rem', flexShrink: 1, minWidth: 0, maxWidth: '30%' }} title={e.name}>{e.name}</Typography>
              {e.namespace && <Typography noWrap variant="caption" sx={{ color: 'text.secondary', flexShrink: 0 }}>{e.namespace}</Typography>}
              <Typography noWrap variant="body2" sx={{ flex: 1, minWidth: 0, color: 'text.secondary' }} title={line}>{line}</Typography>
            </Box>
          )
        })}
      </Box>
      {pages > 1 && (
        <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Pagination size="small" count={pages} page={current} onChange={(_, p) => onPage(p)} />
        </Box>
      )}
    </>
  )
}
