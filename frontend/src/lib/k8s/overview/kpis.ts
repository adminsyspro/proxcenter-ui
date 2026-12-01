// The figures of the overview's KPI cards, from the lists the overview
// already reads and the metrics-server sample. Pure: no I/O.

import type { NodeMetricsResult, ResourceListItem } from '../types'
import { clusterUtilization } from '../metrics'

/** Each figure is null when its list could not be read. */
export interface OverviewKpis {
  nodes: { ready: number; total: number; version: string } | null
  pods: { running: number; total: number; pending: number; failed: number; succeeded: number } | null
  workloads: { ready: number; total: number } | null
  /** Null without a metrics-server sample; metricsError says why. */
  cpu: { pct: number; usedMilli: number; allocMilli: number } | null
  memory: { pct: number; usedBytes: number; allocBytes: number } | null
  metricsError?: string
}

type List = ResourceListItem[] | null

function complete(item: ResourceListItem): boolean {
  const m = /^(\d+)\/(\d+)$/.exec(item.summary?.ready ?? '')
  return m !== null && Number(m[1]) >= Number(m[2])
}

/** The value most items carry ('' when none). */
function mostCommon(values: string[]): string {
  const counts = new Map<string, number>()
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? ''
}

function nodesKpi(nodes: ResourceListItem[]): NonNullable<OverviewKpis['nodes']> {
  return {
    ready: nodes.filter(n => n.summary?.ready === 'True').length,
    total: nodes.length,
    version: mostCommon(nodes.map(n => n.summary?.version ?? '')),
  }
}

function podsKpi(pods: ResourceListItem[]): NonNullable<OverviewKpis['pods']> {
  const phase = (p: string) => pods.filter(x => x.summary?.phase === p).length
  return { running: phase('Running'), total: pods.length, pending: phase('Pending'), failed: phase('Failed'), succeeded: phase('Succeeded') }
}

export function computeKpis(input: {
  nodes: List
  pods: List
  deployments: List
  statefulsets: List
  daemonsets: List
  metrics: NodeMetricsResult | null
}): OverviewKpis {
  const { deployments, statefulsets, daemonsets, metrics } = input
  const workloads = deployments && statefulsets && daemonsets ? [...deployments, ...statefulsets, ...daemonsets] : null
  const sample = metrics && !metrics.errorCode && metrics.nodes.length > 0 ? clusterUtilization(metrics.nodes) : null
  let metricsError: string | undefined
  if (!sample) metricsError = metrics ? (metrics.errorCode ?? 'metrics_unavailable') : 'unreachable'
  return {
    nodes: input.nodes ? nodesKpi(input.nodes) : null,
    pods: input.pods ? podsKpi(input.pods) : null,
    workloads: workloads ? { ready: workloads.filter(complete).length, total: workloads.length } : null,
    cpu: sample ? { pct: sample.cpuPct, usedMilli: sample.cpuUsedMilli, allocMilli: sample.cpuAllocMilli } : null,
    memory: sample ? { pct: sample.memPct, usedBytes: sample.memUsedBytes, allocBytes: sample.memAllocBytes } : null,
    ...(metricsError ? { metricsError } : {}),
  }
}
