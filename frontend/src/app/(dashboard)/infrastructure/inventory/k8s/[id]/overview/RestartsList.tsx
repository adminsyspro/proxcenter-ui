'use client'
import { useEffect, useMemo, useState } from 'react'
import { Box, Pagination, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { ResourceListItem } from '@/lib/k8s/types'
import { topRestarts } from '@/lib/k8s/overviewCharts'
import { RESTART_THRESHOLD } from '@/lib/k8s/issues'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { KindIcon } from '../KindIcon'
import { Panel } from './Panel'
import { SkeletonRows } from './Skeletons'

const PAGE_SIZE = 8

/**
 * The pods that restarted most, a page at a time; a row opens the pod. Grey rows
 * while the pods load; `pods` null once loaded means the list could not be read.
 */
export function RestartsList({ pods, loading = false, onOpen }: {
  pods: ResourceListItem[] | null
  loading?: boolean
  onOpen: (kind: 'pod', item: ResourceListItem) => void
}) {
  const t = useTranslations('kubernetes.explorer.charts')
  const tl = useTranslations('kubernetes.explorer.overview.lists')
  const tStatus = useTranslations('kubernetes.explorer.overview.status')
  const rows = useMemo(() => topRestarts(pods ?? [], Infinity), [pods])
  const byKey = useMemo(() => new Map((pods ?? []).map(p => [`${p.namespace ?? ''}/${p.name}`, p])), [pods])
  const [page, setPage] = useState(1)
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  useEffect(() => { if (page > pages) setPage(1) }, [page, pages])
  const kd = kindByApiKind('pod')

  return (
    <Panel title={t('restartsTitle')} aside={rows.length > 0 ? <Typography variant="caption" sx={{ color: 'text.secondary' }}>({rows.length})</Typography> : undefined}>
      {loading && <SkeletonRows />}
      {!loading && !pods && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{tStatus('notRead')}</Typography>}
      {!loading && pods && rows.length === 0 && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('noRestarts')}</Typography>}
      {rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(r => {
        const item = byKey.get(`${r.namespace}/${r.name}`)
        const open = () => { if (item) onOpen('pod', item) }
        return (
          <Box
            key={`${r.namespace}/${r.name}`}
            role="button"
            tabIndex={0}
            aria-label={`${r.name}, ${tl('restarts', { count: r.restarts })}`}
            onClick={open}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open() } }}
            sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.5, px: 0.75, borderRadius: 1, cursor: 'pointer', minWidth: 0, '&:hover, &:focus-visible': { bgcolor: 'action.hover', outline: 'none' } }}
          >
            <Box sx={{ display: 'flex', flexShrink: 0, color: 'text.secondary' }}><KindIcon icon={kd?.icon ?? 'ri-box-3-line'} iconImg={kd?.iconImg} size={15} /></Box>
            <Typography noWrap variant="body2" sx={{ fontWeight: 600, minWidth: 0 }} title={r.name}>{r.name}</Typography>
            <Typography noWrap variant="caption" sx={{ color: 'text.secondary', flex: 1, minWidth: 0 }}>{r.namespace}</Typography>
            <Typography variant="body2" sx={{ fontWeight: 700, color: r.restarts >= RESTART_THRESHOLD ? 'error.main' : 'text.primary', flexShrink: 0 }}>
              {r.restarts}
            </Typography>
            <Box component="i" className="ri-arrow-right-s-line" sx={{ color: 'text.secondary', fontSize: 16, flexShrink: 0 }} />
          </Box>
        )
      })}
      {pages > 1 && (
        <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Pagination size="small" count={pages} page={page} onChange={(_, p) => setPage(p)} />
        </Box>
      )}
    </Panel>
  )
}
