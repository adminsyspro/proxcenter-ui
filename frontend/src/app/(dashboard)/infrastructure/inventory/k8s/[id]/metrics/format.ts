import { formatBytes } from '@/lib/k8s/metrics'

/** Cores the Kubernetes way: 250m under one core, 1.5 above. */
export function formatCores(v: number): string {
  if (v < 1) return `${Math.round(v * 1000)}m`
  return `${Number(v.toFixed(2))}`
}

export const formatOf = (unit: 'cpu' | 'memory') => (unit === 'cpu' ? formatCores : formatBytes)
