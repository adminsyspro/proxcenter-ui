// How the Kubernetes nodes in use are counted, every tenant together: the
// orchestrator's rule (contract.md "A decisions", internal/api/k8s_quota.go),
// so the frontend refusals, the banner and the orchestrator agree.
//
//  1. each registered cluster counts the HIGHEST of: the nodes its last
//     health check read, the node objects the fleet sweep indexed for it, and
//     for a deployed cluster the nodes of its run;
//  2. plus each run pending, running, scaling or completed without a cluster
//     row (in flight, or finished and not registered yet): its run's nodes.
//     A detached run (its cluster removed from ProxCenter, VMs kept, or found
//     unregistered for over a day) counts nothing: ProxCenter no longer
//     manages those nodes;
//  3. a run's nodes: control planes + workers of its request; while scaling,
//     at least the target of the worker change.

import { requestNodeCount } from './nodeQuota'

export const COUNTED_RUN_STATUSES = ['pending', 'running', 'scaling', 'completed'] as const

export interface QuotaCluster {
  id: string
  healthDetail: unknown
  provisioningRunId: string | null
}

export interface QuotaRun {
  id: string
  status: string
  request: string | null
  /** scaling_nodes: the target of a worker change in progress, null otherwise. */
  scaling: number | null
  /** detached_at set: the cluster was removed with its VMs kept (rule 2 skips it). */
  detached?: boolean
  /** The cluster it deploys. */
  name?: string | null
}

export function runNodes(run: QuotaRun): number {
  const requested = requestNodeCount(run.request)
  return run.status === 'scaling' && typeof run.scaling === 'number' ? Math.max(requested, run.scaling) : requested
}

function healthNodes(detail: unknown): number {
  const n = (detail as { nodesTotal?: unknown } | null)?.nodesTotal
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** One registered cluster: the highest of its health count, its swept nodes and its run's nodes (rule 1). */
export function clusterNodes(c: QuotaCluster, indexed: Map<string, number>, run: QuotaRun | undefined): number {
  return Math.max(healthNodes(c.healthDetail), indexed.get(c.id) ?? 0, run ? runNodes(run) : 0)
}

/** What the total is made of: a registered cluster, or a run counted without one (rule 2). */
export type K8sNodeShare = { clusterId: string; nodes: number } | { runId: string; nodes: number }

export function k8sNodeShares(clusters: QuotaCluster[], indexed: Map<string, number>, runs: QuotaRun[]): K8sNodeShare[] {
  const runById = new Map(runs.map(r => [r.id, r]))
  const registered = new Set(clusters.map(c => c.provisioningRunId))
  return [
    ...clusters.map(c => ({ clusterId: c.id, nodes: clusterNodes(c, indexed, c.provisioningRunId ? runById.get(c.provisioningRunId) : undefined) })),
    ...runs
      .filter(r => !registered.has(r.id) && !r.detached && (COUNTED_RUN_STATUSES as readonly string[]).includes(r.status))
      .map(r => ({ runId: r.id, nodes: runNodes(r) })),
  ]
}

export function countK8sNodes(clusters: QuotaCluster[], indexed: Map<string, number>, runs: QuotaRun[]): number {
  return k8sNodeShares(clusters, indexed, runs).reduce((sum, s) => sum + s.nodes, 0)
}

/**
 * What registering a finished deployment adds: its run is already counted
 * (rule 2) at the run's nodes, so only the nodes found beyond them. A
 * detached run is counted at 0 (runNodesOf), so all its nodes.
 */
export function registerRequested(nodesRead: number, runNodeCount: number): number {
  return Math.max(0, nodesRead - runNodeCount)
}
