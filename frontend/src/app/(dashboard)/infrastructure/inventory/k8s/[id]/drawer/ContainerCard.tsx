'use client'
import { Box, Chip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { ContainerInfo, ContainerResources } from '@/lib/k8s/types'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import { CopyButton } from './CopyButton'

const OK = '#4caf50'
const BAD = '#f44336'
const WARN = '#ff9800'

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0, fontSize: '0.75rem' }}>
      <Box sx={{ width: 76, flexShrink: 0, opacity: 0.6 }}>{label}</Box>
      <Box sx={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{children}</Box>
    </Box>
  )
}

/** A container of a pod: state, image, restarts, why it waits, how it last ended, ports, requests and limits. */
export function ContainerCard({ c }: { c: ContainerInfo }) {
  const t = useTranslations('kubernetes.explorer.drawer')
  const finished = c.state === 'terminated:Completed'
  // A running init container (or a native sidecar) is not expected to be ready.
  const healthy = c.ready || finished || (!!c.init && c.state === 'running')
  const resources = (r?: ContainerResources) => [r?.cpu ? t('cpu', { value: r.cpu }) : null, r?.memory ? t('memory', { value: r.memory }) : null].filter(Boolean).join(' · ')
  const last = c.lastExit
  return (
    <Box
      role="group"
      aria-label={c.name}
      sx={{ border: 1, borderColor: healthy ? 'divider' : BAD, borderRadius: 1, p: 1, mb: 1, display: 'flex', flexDirection: 'column', gap: 0.4 }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>{c.name}</Typography>
        {c.init && <Chip size="small" label={t('init')} sx={{ height: 18, fontSize: '0.62rem' }} />}
        {finished ? (
          <Chip size="small" label={t('completed')} sx={{ height: 18, fontSize: '0.62rem', bgcolor: `${OK}26`, color: OK }} />
        ) : (
          <Chip size="small" label={c.ready ? t('ready') : t('notReady')} sx={{ height: 18, fontSize: '0.62rem', bgcolor: `${healthy ? OK : BAD}26`, color: healthy ? OK : BAD }} />
        )}
        {c.waiting?.reason && <Chip size="small" label={c.waiting.reason} sx={{ height: 18, fontSize: '0.62rem', bgcolor: `${WARN}26`, color: WARN }} />}
      </Box>
      <Row label={t('image')}>
        <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25 }}>{c.image}<CopyButton value={c.image} /></Box>
      </Row>
      <Row label={t('restarts')}>
        <Box component="span" sx={{ color: c.restartCount > 0 ? BAD : 'inherit' }}>{c.restartCount}</Box>
      </Row>
      {c.waiting?.message && <Row label={t('waiting')}>{c.waiting.message}</Row>}
      {last && (
        <Row label={t('lastExitLabel')}>
          <Box component="span" sx={{ color: last.exitCode === 0 ? 'inherit' : BAD }}>
            {last.finishedAt
              ? t('lastExitAge', { reason: last.reason, code: last.exitCode, age: relativeAge(last.finishedAt) })
              : t('lastExit', { reason: last.reason, code: last.exitCode })}
          </Box>
        </Row>
      )}
      {(c.ports?.length ?? 0) > 0 && (
        <Row label={t('ports')}>
          <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
            {c.ports!.map((p, i) => <Chip key={`${p}#${i}`} size="small" variant="outlined" label={p} sx={{ height: 18, fontSize: '0.62rem' }} />)}
          </Box>
        </Row>
      )}
      {c.requests && <Row label={t('requests')}>{resources(c.requests)}</Row>}
      {c.limits && <Row label={t('limits')}>{resources(c.limits)}</Row>}
    </Box>
  )
}
