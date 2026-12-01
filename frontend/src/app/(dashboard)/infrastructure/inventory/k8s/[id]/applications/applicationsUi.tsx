'use client'
import { Box } from '@mui/material'
import type { AppHealth, AppSource, WorkloadKind } from '@/lib/k8s/applications/model'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { KindIcon } from '../KindIcon'
import { ToolLogo } from '../gitops/ToolLogo'
import { HELM_ICON } from '../helm/helmUi'

export const APPLICATIONS_ICON = 'ri-apps-2-line'
export const HEALTH_ORDER: AppHealth[] = ['unhealthy', 'degraded', 'healthy', 'idle']
export const HEALTH_COLOR: Record<AppHealth, string> = { unhealthy: '#f44336', degraded: '#ff9800', healthy: '#4caf50', idle: '#9e9e9e' }
export const SOURCE_ORDER: AppSource[] = ['argocd', 'flux', 'helm', 'label', 'ungrouped']

/** The icon at the start of an application's row: where it comes from. */
export function SourceIcon({ source, size = 16 }: { source: AppSource; size?: number }) {
  if (source === 'argocd' || source === 'flux') return <ToolLogo tool={source} size={size} />
  const icon = { helm: HELM_ICON, label: 'ri-price-tag-3-line', ungrouped: 'ri-stack-line' }[source]
  return <Box component="i" className={icon} sx={{ fontSize: size, opacity: 0.8, flexShrink: 0 }} />
}

export function WorkloadIcon({ kind, size = 15 }: { kind: WorkloadKind; size?: number }) {
  const def = kindByApiKind(kind)
  return <KindIcon icon={def?.icon ?? 'ri-box-3-line'} iconImg={def?.iconImg} size={size} />
}

export function HealthDot({ health, size = 8 }: { health: AppHealth; size?: number }) {
  return <Box sx={{ width: size, height: size, borderRadius: '50%', bgcolor: HEALTH_COLOR[health], flexShrink: 0 }} />
}
