'use client'
import { useEffect, useState } from 'react'
import { Box, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { ResourceListItem } from '@/lib/k8s/types'
import type { TopPod } from '@/lib/k8s/metrics/series'
import { formatBytes } from '@/lib/k8s/metrics'
import { formatCores } from './format'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { KindIcon } from '../KindIcon'
import { Panel } from '../overview/Panel'

type Top = { cpu: TopPod[]; memory: TopPod[] }
/** Without a Prometheus that collects the containers' metrics the card stays away: the Metrics tab explains why. */
const QUIET = new Set(['no_prometheus', 'no_cadvisor', 'config'])
const SHOWN_ERRORS = new Set(['unreachable', 'forbidden', 'timeout', 'bad_answer', 'tls', 'blocked', 'too_large'])

function Column({ title, rows, format, onOpen }: { title: string; rows: TopPod[]; format: (v: number) => string; onOpen: (p: TopPod) => void }) {
  const t = useTranslations('kubernetes.metrics')
  const kd = kindByApiKind('pod')
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', fontWeight: 600, mb: 0.5 }}>{title}</Typography>
      {rows.length === 0 && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('top.empty')}</Typography>}
      {rows.map(p => (
        <Box
          key={`${p.namespace}/${p.pod}`}
          role="button"
          tabIndex={0}
          aria-label={`${p.pod}, ${p.namespace}`}
          onClick={() => onOpen(p)}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(p) } }}
          sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.5, px: 0.75, borderRadius: 1, cursor: 'pointer', minWidth: 0, '&:hover, &:focus-visible': { bgcolor: 'action.hover', outline: 'none' } }}
        >
          <Box sx={{ display: 'flex', flexShrink: 0, color: 'text.secondary' }}><KindIcon icon={kd?.icon ?? 'ri-box-3-line'} iconImg={kd?.iconImg} size={15} /></Box>
          <Typography noWrap variant="body2" sx={{ fontWeight: 600, minWidth: 0 }} title={p.pod}>{p.pod}</Typography>
          <Typography noWrap variant="caption" sx={{ color: 'text.secondary', flex: 1, minWidth: 0 }}>{p.namespace}</Typography>
          <Typography variant="body2" sx={{ fontWeight: 700, flexShrink: 0 }}>{format(p.value)}</Typography>
        </Box>
      ))}
    </Box>
  )
}

/** The ten pods using the most CPU and memory now, from the cluster's Prometheus; a row opens the pod. */
export function TopPodsCard({ clusterId, onOpen, refreshTick = 0 }: {
  clusterId: string
  onOpen: (kind: 'pod', item: ResourceListItem) => void
  refreshTick?: number
}) {
  const t = useTranslations('kubernetes.metrics')
  const [top, setTop] = useState<Top | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/metrics/top`, { signal: ac.signal })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((body: Top & { error?: string }) => {
        setError(body.error ?? null)
        setTop(body.error ? null : { cpu: body.cpu ?? [], memory: body.memory ?? [] })
      })
      .catch(() => { if (!ac.signal.aborted) { setTop(null); setError('generic') } })
    return () => ac.abort()
  }, [clusterId, refreshTick])

  if (error && QUIET.has(error)) return null
  if (!top && !error) return null
  const open = (p: TopPod) => onOpen('pod', { kind: 'pod', name: p.pod, namespace: p.namespace, uid: '', createdAt: '', summary: {} })
  return (
    <Panel title={t('top.title')}>
      {error && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t(`error.${SHOWN_ERRORS.has(error) ? error : 'generic'}`)}</Typography>}
      {top && (
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', lg: '1fr 1fr' }, gap: 2 }}>
          <Column title={t('top.cpu')} rows={top.cpu} format={formatCores} onOpen={open} />
          <Column title={t('top.memory')} rows={top.memory} format={formatBytes} onOpen={open} />
        </Box>
      )}
    </Panel>
  )
}
