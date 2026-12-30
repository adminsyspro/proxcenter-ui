'use client'
import { Box, LinearProgress, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { DetailBar } from '@/lib/k8s/types'
import { quotaQuantityText } from '@/lib/k8s/quotaDetail'

/** Green under 80 %, orange from 80 %, red when the quota is used up. */
export function barColor(ratio: number): 'success' | 'warning' | 'error' {
  if (ratio >= 1) return 'error'
  if (ratio >= 0.8) return 'warning'
  return 'success'
}

/** Quota resources with a name people read; the others keep Kubernetes' own. */
const RESOURCE_LABEL: Record<string, string> = {
  pods: 'pods',
  cpu: 'cpu', 'requests.cpu': 'cpuRequests', 'limits.cpu': 'cpuLimits',
  memory: 'memory', 'requests.memory': 'memoryRequests', 'limits.memory': 'memoryLimits',
  'requests.storage': 'storageRequests', persistentvolumeclaims: 'volumeClaims', services: 'services',
}

/**
 * The resources of a quota: what is used out of the limit, one bar each, in
 * words and units people read. The quota's name comes first only when the
 * bars belong to several quotas.
 */
export function QuotaBars({ bars }: { bars: DetailBar[] }) {
  const t = useTranslations('kubernetes.explorer.quotaBar')
  const several = new Set(bars.map(b => b.quota).filter(Boolean)).size > 1
  const labelOf = (b: DetailBar) => {
    if (!b.resource) return b.label
    const name = RESOURCE_LABEL[b.resource] ? t(RESOURCE_LABEL[b.resource]) : b.resource
    return several && b.quota ? `${b.quota} · ${name}` : name
  }
  return (
    <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
      {bars.map(b => {
        const label = labelOf(b)
        const value = (v: string) => (b.resource ? quotaQuantityText(b.resource, v) : v)
        return (
          <Box component="li" key={b.label} data-testid="quota-bar">
            <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1 }}>
              <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0, fontSize: '0.8rem' }} title={b.resource ?? b.label}>{label}</Typography>
              <Typography variant="caption" sx={{ color: 'text.secondary', flexShrink: 0 }}>{`${value(b.used)} / ${value(b.hard)}`}</Typography>
            </Box>
            {b.ratio !== null && (
              <LinearProgress
                variant="determinate"
                color={barColor(b.ratio)}
                value={Math.min(100, Math.round(b.ratio * 100))}
                aria-label={label}
                sx={{ height: 6, borderRadius: 3, mt: 0.25, bgcolor: 'action.hover' }}
              />
            )}
          </Box>
        )
      })}
    </Box>
  )
}
