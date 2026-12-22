'use client'
import { useEffect, useMemo, useState } from 'react'
import { Box, Pagination, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { EventItem } from '@/lib/k8s/types'
import { recentWarnings, relativeAge } from '@/lib/k8s/overviewCharts'
import { Panel } from './Panel'
import { SkeletonRows } from './Skeletons'

const PAGE_SIZE = 8

/** The cluster's warning events, latest first, a page at a time; grey rows while they load. */
export function WarningsList({ events, error, loading = false }: { events: EventItem[]; error?: string; loading?: boolean }) {
  const t = useTranslations('kubernetes.explorer.charts')
  const tStatus = useTranslations('kubernetes.explorer.overview.status')
  const rows = useMemo(() => recentWarnings(events, Infinity), [events])
  const [page, setPage] = useState(1)
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  useEffect(() => { if (page > pages) setPage(1) }, [page, pages])

  let empty: string | null = null
  if (loading) empty = null
  else if (error) empty = error === 'forbidden' ? t('forbidden') : tStatus('notRead')
  else if (rows.length === 0) empty = t('noWarnings')

  return (
    <Panel title={t('warningsTitle')} aside={rows.length > 0 ? <Typography variant="caption" sx={{ color: 'text.secondary' }}>({rows.length})</Typography> : undefined}>
      {loading && <SkeletonRows />}
      {empty && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{empty}</Typography>}
      <Box component="ul" aria-label={t('warningsTitle')} sx={{ listStyle: 'none', m: 0, p: 0 }}>
        {rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((e, i) => (
          // Two events can share object, reason and time (one per container, per volume): the position keeps the key unique.
          <Box component="li" key={`${e.object}/${e.reason}/${e.lastSeen}/${(page - 1) * PAGE_SIZE + i}`} sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.5, px: 0.75, minWidth: 0 }}>
            <Box component="i" className="ri-error-warning-fill" sx={{ color: 'warning.main', fontSize: 16, flexShrink: 0 }} />
            <Typography noWrap variant="body2" sx={{ fontWeight: 600, flexShrink: 0 }}>{e.reason}</Typography>
            <Typography noWrap variant="caption" sx={{ color: 'text.secondary', flexShrink: 0, maxWidth: '30%' }} title={e.object}>{e.object}</Typography>
            <Typography noWrap variant="body2" sx={{ color: 'text.secondary', flex: 1, minWidth: 0 }} title={e.message}>{e.message}</Typography>
            {e.count > 1 && <Typography variant="caption" sx={{ color: 'text.secondary', flexShrink: 0 }}>×{e.count}</Typography>}
            <Typography variant="caption" sx={{ color: 'text.secondary', flexShrink: 0, width: 32, textAlign: 'right' }}>{relativeAge(e.lastSeen)}</Typography>
          </Box>
        ))}
      </Box>
      {pages > 1 && (
        <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Pagination size="small" count={pages} page={page} onChange={(_, p) => setPage(p)} />
        </Box>
      )}
    </Panel>
  )
}
