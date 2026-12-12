'use client'
import { Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { ClusterCounts } from '@/lib/k8s/server/counts'

/** Sum of one figure over the clusters that gave it; null when none did. */
function total(counts: Record<string, ClusterCounts>, key: keyof ClusterCounts): number | null {
  const known = Object.values(counts).map(c => c[key]).filter((n): n is number => typeof n === 'number')
  return known.length > 0 ? known.reduce((a, b) => a + b, 0) : null
}

/** "(3 clusters, 6 nodes, 87 pods)" beside the Kubernetes section of the inventory tree. */
export function K8sSectionCounts({ clusters, counts }: { clusters: number; counts: Record<string, ClusterCounts> | null }) {
  const t = useTranslations('kubernetes.tree')
  const nodes = counts ? total(counts, 'nodes') : null
  const pods = counts ? total(counts, 'pods') : null
  const parts = [
    t('clusters', { count: clusters }),
    nodes === null ? null : t('nodes', { count: nodes }),
    pods === null ? null : t('pods', { count: pods }),
  ].filter(Boolean)
  return <Typography variant="caption" sx={{ opacity: 0.5 }}>({parts.join(', ')})</Typography>
}
