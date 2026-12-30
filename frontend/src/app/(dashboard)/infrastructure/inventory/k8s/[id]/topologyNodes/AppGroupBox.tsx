'use client'
import { Handle, Position } from '@xyflow/react'
import { Box, ButtonBase, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { ALL_FRAME, CLUSTER_FRAME, type GroupSummary } from '@/lib/k8s/topology/view'

interface AppGroupBoxData {
  label: string
  groupKey: string
  shared?: boolean
  count?: number
  width: number
  height: number
  collapsed?: boolean
  summary?: GroupSummary
  icon?: string
  onToggle?: (key: string) => void
}

/** A frame of the topology: a namespace, an application or the whole cluster; folds to a summary. */
export function AppGroupBox({ data }: { data: AppGroupBoxData }) {
  const t = useTranslations('kubernetes.topology')
  let label = data.label
  if (data.groupKey === CLUSTER_FRAME) label = t('clusterWide')
  else if (data.groupKey === ALL_FRAME) label = t('allResources')
  else if (data.shared) label = `${data.label} (${t('group.shared')})`
  const unhealthy = data.summary?.unhealthy ?? 0
  const degraded = data.summary?.degraded ?? 0
  let dot = 'success.main'
  if (unhealthy > 0) dot = 'error.main'
  else if (degraded > 0) dot = 'warning.main'
  // Read by a screen reader: the name, how many resources, and what is wrong.
  const spoken = [label, String(data.count ?? 0), unhealthy > 0 ? t('frame.unhealthy', { count: unhealthy }) : '', degraded > 0 ? t('frame.degraded', { count: degraded }) : '']
    .filter(Boolean).join(', ')
  const counts: Array<[string, number]> = Object.entries(data.summary?.kindCounts ?? {})
  const kinds = counts
    .map(([kind, count]) => (t.has(`apps.kind.${kind}`) ? t(`apps.kind.${kind}`, { count }) : `${count} ${kind}`))
    .join(' · ')

  const header = (
    <>
      {data.onToggle && (
        <Box component="i" className={data.collapsed ? 'ri-arrow-right-s-line' : 'ri-arrow-down-s-line'} sx={{ fontSize: 16, color: 'text.secondary' }} />
      )}
      <Box component="i" className={data.icon ?? 'ri-apps-line'} sx={{ fontSize: 14, color: 'text.secondary' }} />
      <Typography variant="body2" noWrap sx={{ fontWeight: 600, minWidth: 0 }}>{label}</Typography>
      <Box sx={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, bgcolor: dot }} />
      {typeof data.count === 'number' && (
        <Typography variant="caption" sx={{ color: 'text.secondary', ml: 'auto', flexShrink: 0 }}>{data.count}</Typography>
      )}
    </>
  )

  return (
    <Box
      sx={{
        position: 'absolute',
        inset: 0,
        border: '1px solid',
        borderColor: 'divider',
        borderStyle: data.shared ? 'dashed' : 'solid',
        borderRadius: 2,
        overflow: 'hidden',
        bgcolor: 'background.paper',
      }}
    >
      {data.onToggle ? (
        <ButtonBase
          className="nodrag"
          aria-label={spoken}
          aria-expanded={!data.collapsed}
          onClick={e => { e.stopPropagation(); data.onToggle!(data.groupKey) }}
          sx={{
            width: '100%', height: 40, px: 1.5, gap: 0.75, justifyContent: 'flex-start',
            borderBottom: '1px solid', borderColor: 'divider',
            '&:hover': { bgcolor: 'action.hover', '& .MuiTypography-root': { color: 'primary.main' } },
          }}
        >
          {header}
        </ButtonBase>
      ) : (
        <Box sx={{ display: 'flex', alignItems: 'center', height: 40, px: 1.5, gap: 0.75, borderBottom: '1px solid', borderColor: 'divider' }}>{header}</Box>
      )}
      {data.collapsed && (
        <Box sx={{ px: 1.5, py: 1, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
          <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={kinds}>
            {kinds}
          </Typography>
          {unhealthy > 0 && (
            <Typography variant="caption" sx={{ display: 'block', color: 'error.main' }}>{t('frame.unhealthy', { count: unhealthy })}</Typography>
          )}
          {degraded > 0 && (
            <Typography variant="caption" sx={{ display: 'block', color: 'warning.main' }}>{t('frame.degraded', { count: degraded })}</Typography>
          )}
        </Box>
      )}
      <Handle type="target" position={Position.Top} style={{ opacity: 0 }} />
      <Handle type="source" position={Position.Bottom} style={{ opacity: 0 }} />
    </Box>
  )
}
