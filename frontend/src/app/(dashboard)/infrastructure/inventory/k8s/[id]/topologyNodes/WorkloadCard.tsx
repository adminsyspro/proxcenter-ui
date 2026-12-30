'use client'
import { Handle, Position } from '@xyflow/react'
import { Box, Typography, alpha, useTheme } from '@mui/material'
import { useTranslations } from 'next-intl'
import { healthColor, kindColor, kindIcon } from '@/lib/k8s/k8sTopologyColors'
import type { DetailRef, K8sVolumeStorage } from '@/lib/k8s/topologyTypes'

interface WorkloadCardData {
  kind: string
  name: string
  subline?: string
  healthy: boolean
  reason?: string
  detailRef?: DetailRef
  podCount?: number
  healthyCount?: number
  completed?: number
  failed?: number
  active?: number
  incomplete?: boolean
  synthetic?: boolean
  storage?: K8sVolumeStorage
  restarts?: number
  warnings?: number
  width: number
  height: number
}

export function WorkloadCard({ data, selected }: { data: WorkloadCardData; selected?: boolean }) {
  const t = useTranslations('kubernetes.topology')
  const theme = useTheme()
  const hColor = healthColor(data.healthy, data.reason)
  // Each kind its tint, so the cards read at a glance; a problem shows as an error border, the selection as the primary one.
  const accent = kindColor(data.kind)
  const tint = alpha(accent, theme.palette.mode === 'dark' ? 0.18 : 0.09)
  let border = alpha(accent, 0.5)
  if (selected) border = theme.palette.primary.main
  else if (!data.healthy) border = theme.palette.error.main

  // A volume on Proxmox names its storage and node first (shown only to who sees the infrastructure).
  const px = data.storage?.proxmox
  const subline = px ? [`${px.storage} @ ${px.node}`, data.subline].filter(Boolean).join(' · ') : data.subline
  const podLine = typeof data.podCount === 'number'
    ? `${data.healthyCount ?? 0}/${data.podCount} ${t('card.ready')}`
    : undefined

  return (
    <Box
      sx={{
        width: data.width,
        height: data.height,
        border: '1px solid',
        borderColor: border,
        borderRadius: 1.5,
        bgcolor: tint,
        '&:hover': { borderColor: 'primary.main' },
        p: 1,
        display: 'flex',
        flexDirection: 'column',
        gap: 0.4,
        position: 'relative',
        boxSizing: 'border-box',
      }}
    >
      <Handle type="target" position={Position.Left} />
      <Handle type="source" position={Position.Right} />

      {/* Kind badge + health dot */}
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 0.5 }}>
        <Box
          sx={{
            color: accent,
            borderRadius: 0.75,
            fontSize: '0.7rem',
            fontWeight: 700,
            textTransform: 'uppercase',
            letterSpacing: 0.3,
            lineHeight: 1.6,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 0.4,
          }}
        >
          <i className={kindIcon(data.kind)} style={{ fontSize: '0.75rem' }} />
          {t.has(`badge.${data.kind}`) ? t(`badge.${data.kind}`) : data.kind}
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexShrink: 0 }}>
          {!!data.restarts && (
            <Box role="img" aria-label={t('card.restarts', { count: data.restarts })} title={t('card.restarts', { count: data.restarts })} sx={{ display: 'flex', alignItems: 'center', gap: 0.25, fontSize: '0.7rem', color: 'text.secondary' }}>
              <i className="ri-restart-line" style={{ fontSize: '0.75rem' }} />{data.restarts}
            </Box>
          )}
          {!!data.warnings && (
            <Box role="img" aria-label={t('card.warnings', { count: data.warnings })} title={t('card.warnings', { count: data.warnings })} sx={{ display: 'flex', alignItems: 'center', gap: 0.25, fontSize: '0.7rem', color: 'warning.main' }}>
              <i className="ri-error-warning-line" style={{ fontSize: '0.75rem' }} />{data.warnings}
            </Box>
          )}
          <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: hColor }} />
        </Box>
      </Box>

      {/* Name */}
      <Typography
        variant="body2"
        sx={{ fontWeight: 600, fontSize: '0.875rem', lineHeight: 1.2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
      >
        {data.name}
      </Typography>

      {/* Subline or pod count */}
      {(subline || podLine) && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
          {data.storage?.proxmox && (
            <Box component="i" className="ri-server-line" role="img" aria-label={t('card.proxmoxStorage')} title={t('card.proxmoxStorage')} sx={{ fontSize: '0.75rem', color: 'text.secondary', flexShrink: 0 }} />
          )}
          <Typography
            variant="caption"
            sx={{ color: 'text.secondary', fontSize: '0.75rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {subline ?? podLine}
          </Typography>
        </Box>
      )}

      {/* Reason when unhealthy */}
      {data.reason && (
        <Typography
          variant="caption"
          sx={{ color: data.healthy ? 'warning.main' : 'error.main', fontSize: '0.75rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {data.reason}
        </Typography>
      )}
    </Box>
  )
}
