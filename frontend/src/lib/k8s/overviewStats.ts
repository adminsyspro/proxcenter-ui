// Colour of a KPI gauge from a ready / total count.

export interface KindStat {
  /** Total resources of this kind across all namespaces. */
  total: number
  /** Subset considered healthy (ready / active / fully-replicated). */
  healthy: number
}

/**
 * Gauge colour from a stat: green when fully healthy, amber when degraded,
 * red when mostly down, grey when empty or not yet loaded. Thresholds mirror
 * the dashboard node-score palette for product consistency.
 */
export function healthRatioColor(stat: KindStat | null): string {
  if (!stat || stat.total === 0) return '#9e9e9e'
  const pct = (stat.healthy / stat.total) * 100
  if (pct >= 80) return '#4caf50'
  if (pct >= 50) return '#ff9800'
  return '#f44336'
}
