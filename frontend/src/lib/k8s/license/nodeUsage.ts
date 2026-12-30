// Server side of the K8S add-on quota: the Kubernetes nodes of the
// installation, every tenant together, against the licensed quantity, counted
// with the orchestrator's rule (./count.ts). The orchestrator guards deploying
// and adding workers itself; the frontend routes it never sees (import,
// register of a deployed run) count and write inside withK8sNodeQuota, under
// the same advisory lock as the orchestrator, so an import, a registration and
// a deployment cannot all slip under the quantity together.

import { NextResponse } from 'next/server'
import type { Prisma } from '@prisma/client'

import { prisma } from '@/lib/db/prisma'
import { _impl as licenseImpl } from '@/lib/auth/requireEnterprise'
import { k8sNodeQuota } from '@/lib/license/features'

import { COUNTED_RUN_STATUSES, clusterNodes, countK8sNodes, k8sNodeShares, runNodes, type QuotaRun } from './count'
import {
  K8S_NODE_COUNT_UNAVAILABLE, K8S_NODE_COUNT_UNAVAILABLE_MESSAGE, nodeQuotaAllows, quotaRefusalBody,
  type K8sNodeUsageFigures,
} from './nodeQuota'

/** The base client or the client of a transaction. */
type Db = typeof prisma | Prisma.TransactionClient

/** The lock the orchestrator takes around its count and the run it records (contract.md "A decisions"). */
export const K8S_QUOTA_LOCK_KEY = 'proxcenter.k8s_node_quota'

/** Which of the orchestrator's tables exist. */
async function orchestratorTables(db: Db): Promise<{ objects: boolean; runs: boolean }> {
  const rows = await db.$queryRaw<{ objects: boolean; runs: boolean }[]>`
    SELECT to_regclass('kubernetes_objects') IS NOT NULL AS objects, to_regclass('provisioning_runs') IS NOT NULL AS runs`
  return rows[0] ?? { objects: false, runs: false }
}

type RunRow = { id: string; status: string; request: string | null; scaling: string | null; detached: string | null; name?: string | null }

const toQuotaRun = (r: RunRow): QuotaRun => {
  const scaling = r.scaling === null ? Number.NaN : Number(r.scaling)
  return { id: r.id, status: r.status, request: r.request, scaling: Number.isFinite(scaling) ? scaling : null, detached: !!r.detached, name: r.name }
}

/**
 * What the orchestrator's tables say: the node objects its fleet sweep indexed
 * per cluster, and the runs that count (those of registered clusters, and the
 * runs pending, running, scaling or completed). scaling_nodes and
 * detached_at are read through to_jsonb so an orchestrator without the
 * columns reads as null. A missing
 * table is an error: the count would be too low.
 */
async function readOrchestrator(db: Db, clusterRunIds: string[]): Promise<{ indexed: Map<string, number>; runs: QuotaRun[] }> {
  const tables = await _usage.orchestratorTables(db)
  // Without them the count would read too low: refuse to count (fail closed, as the orchestrator).
  if (!tables.objects || !tables.runs) throw new Error('an orchestrator table is missing (kubernetes_objects, provisioning_runs)')
  const indexed = new Map<string, number>()
  const nodeRows = await db.$queryRaw<{ cluster_id: string; n: number }[]>`
    SELECT cluster_id, COUNT(*)::int AS n FROM kubernetes_objects WHERE kind = 'node' GROUP BY cluster_id`
  for (const r of nodeRows) indexed.set(r.cluster_id, Number(r.n))
  const statuses = [...COUNTED_RUN_STATUSES]
  const rows = await db.$queryRaw<RunRow[]>`
    SELECT r.id, r.status, r.request_json::text AS request, to_jsonb(r) ->> 'scaling_nodes' AS scaling, to_jsonb(r) ->> 'detached_at' AS detached, r.cluster_name AS name
    FROM provisioning_runs r WHERE r.status = ANY(${statuses}) OR r.id = ANY(${clusterRunIds})`
  return { indexed, runs: rows.map(toQuotaRun) }
}

async function readCounted(db: Db) {
  const clusters = await db.kubernetesCluster.findMany({ select: { id: true, name: true, healthDetail: true, provisioningRunId: true } })
  const runIds = clusters.map(c => c.provisioningRunId).filter((id): id is string => !!id)
  return { clusters, ...(await _usage.readOrchestrator(db, runIds)) }
}

/** Nodes in use, all tenants (orchestrator rule, see ./count.ts). */
async function k8sNodeUsage(db: Db = prisma): Promise<number> {
  const { clusters, indexed, runs } = await readCounted(db)
  return countK8sNodes(clusters, indexed, runs)
}

/** What that number is made of, by cluster; `id` is that of the run while its cluster is not registered. */
export async function k8sNodesByCluster(): Promise<{ id: string; name: string; count: number }[]> {
  const { clusters, indexed, runs } = await readCounted(prisma)
  const names = new Map<string, string | null | undefined>([...runs, ...clusters].map(c => [c.id, c.name]))
  return k8sNodeShares(clusters, indexed, runs).map(s => {
    const id = "clusterId" in s ? s.clusterId : s.runId
    return { id, name: names.get(id) || id, count: s.nodes }
  })
}

/** Indirection so tests can stub the orchestrator's tables. @internal */
export const _usage = { readOrchestrator, orchestratorTables }

export { k8sNodeUsage }

/** The nodes the quota counts for a run with no cluster row; 0 when it cannot be read or is detached. */
export async function runNodesOf(db: Db, runId: string): Promise<number> {
  const { runs } = await _usage.readOrchestrator(db, [runId])
  const run = runs.find(r => r.id === runId)
  return run && !run.detached ? runNodes(run) : 0
}

/** The nodes one registered cluster counts for now (orchestrator rule); 0 when it does not exist. */
export async function clusterNodesOf(db: Db, clusterId: string): Promise<number> {
  const cluster = await db.kubernetesCluster.findUnique({ where: { id: clusterId }, select: { id: true, healthDetail: true, provisioningRunId: true } })
  if (!cluster) return 0
  const { indexed, runs } = await _usage.readOrchestrator(db, cluster.provisioningRunId ? [cluster.provisioningRunId] : [])
  return clusterNodes(cluster, indexed, runs.find(r => r.id === cluster.provisioningRunId))
}

/** The licensed quantity (0 without the add-on) and the nodes in use. */
export async function k8sNodeQuotaFigures(): Promise<K8sNodeUsageFigures> {
  const [license, used] = await Promise.all([licenseImpl.getServerLicense(), k8sNodeUsage()])
  return { licensed: k8sNodeQuota(license), used }
}

const countUnavailable = () =>
  NextResponse.json({ error: K8S_NODE_COUNT_UNAVAILABLE_MESSAGE, code: K8S_NODE_COUNT_UNAVAILABLE }, { status: 503 })

class QuotaRefused extends Error {
  constructor(readonly response: Response) { super('k8s node quota') }
}

/**
 * Runs `write` (the registration of nodes) only if adding `requested` nodes
 * keeps the installation within its quantity: one transaction that takes the
 * orchestrator's advisory lock, counts, then writes. Refused: 403 with the
 * contract body; nodes in use that cannot be counted: 503 (fail closed, as
 * the orchestrator). `requested` may be computed in the transaction. Adding
 * nothing is never refused. The lock comes first, before any row lock, and
 * the transaction holds no network call: the caller reads the cluster's nodes
 * before (callers test `'response' in result`, which the non-strict build narrows).
 */
export async function withK8sNodeQuota<T>(
  requested: number | ((tx: Prisma.TransactionClient) => Promise<number>),
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  const license = await licenseImpl.getServerLicense()
  // A license the orchestrator could not give is not "0 licensed": the count is unavailable.
  if (license.resolved !== true) return { ok: false, response: countUnavailable() }
  const licensed = k8sNodeQuota(license)
  try {
    const value = await prisma.$transaction(async tx => {
      let adding: number
      let used: number
      try {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${K8S_QUOTA_LOCK_KEY}))`
        adding = typeof requested === 'number' ? requested : await requested(tx)
        used = adding > 0 ? await k8sNodeUsage(tx) : 0
      } catch (e) {
        console.error('[k8s-quota] the Kubernetes nodes in use cannot be counted:', e instanceof Error ? e.message : 'unknown error')
        throw new QuotaRefused(countUnavailable())
      }
      if (!nodeQuotaAllows(licensed, used, adding)) {
        throw new QuotaRefused(NextResponse.json(quotaRefusalBody({ licensed, used, requested: adding }), { status: 403 }))
      }
      return write(tx)
    })
    return { ok: true, value }
  } catch (e) {
    if (e instanceof QuotaRefused) return { ok: false, response: e.response }
    throw e
  }
}

/** The code a quota refusal answers with (K8S_NODE_QUOTA, k8s_node_count_unavailable...), for the audit line. */
export async function refusalCode(res: Response): Promise<string | undefined> {
  const body = await res.clone().json().catch(() => null) as { code?: unknown; error?: unknown } | null
  const code = body?.code ?? body?.error
  return typeof code === 'string' ? code : undefined
}
