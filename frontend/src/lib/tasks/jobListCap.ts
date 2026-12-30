/**
 * Task Center list cap (roadmap#287).
 *
 * The Task Center merges rows from several sources, sorts them newest first
 * and used to keep the first `limit` of them, whatever their status. A long
 * migration then vanished from the page as soon as 50 newer rows existed,
 * for instance the guests of a host maintenance started after it, while the
 * Running card still counted it. The cap now applies to the history only:
 * every row whose work is not over is always listed, ahead of the history.
 */

import { HOST_DRAIN_JOB_TYPE } from "./hostDrainRows"

/** Statuses of a Task Center row whose work is not over. */
export const ACTIVE_JOB_STATUSES: ReadonlySet<string> = new Set(["running", "pending", "queued", "paused"])

export interface CappableJob {
  id: string
  type?: string
  status?: string
  metadata?: { drainId?: string } | null
}

/**
 * Whether a row is still in progress. A drain guest only counts while its
 * drain does: a guest still marked pending on a drain that has ended would
 * otherwise stay pinned above the history for good.
 */
function isActiveJob(job: CappableJob, drainActive: ReadonlyMap<string, boolean>): boolean {
  if (!ACTIVE_JOB_STATUSES.has(job.status ?? "")) return false
  const drainId = job.type === HOST_DRAIN_JOB_TYPE ? job.metadata?.drainId : undefined

  return drainId ? drainActive.get(drainId) !== false : true
}

/**
 * Every active row, then at most `limit` rows of history, each part in the
 * order of `jobs` (newest first). A `limit` of 0 or less keeps the whole
 * history.
 */
export function capJobHistory<T extends CappableJob>(jobs: T[], limit: number): T[] {
  const drainActive = new Map<string, boolean>()
  for (const job of jobs) {
    if (job.type === HOST_DRAIN_JOB_TYPE && !job.metadata?.drainId) {
      drainActive.set(job.id, ACTIVE_JOB_STATUSES.has(job.status ?? ""))
    }
  }

  const active: T[] = []
  const history: T[] = []
  for (const job of jobs) (isActiveJob(job, drainActive) ? active : history).push(job)

  return [...active, ...(limit > 0 ? history.slice(0, limit) : history)]
}

/**
 * Every item still in progress, wherever it sits, plus the first `limit` of
 * the others, all in the order of `items`. A `limit` of 0 or less keeps
 * everything. The same rule as capJobHistory for lists whose order the
 * caller keeps (the task bar sorts its rows itself).
 */
export function limitKeepingInProgress<T>(items: T[], limit: number, inProgress: (item: T) => boolean): T[] {
  if (!(limit > 0)) return items
  let kept = 0

  return items.filter(item => inProgress(item) || kept++ < limit)
}

/** Rows of several reads of the same source, each id once, the later read winning. */
export function dedupeById<T extends { id?: unknown }>(...lists: T[][]): T[] {
  const byId = new Map<unknown, T>()
  const anonymous: T[] = []
  for (const list of lists) {
    for (const row of list) {
      if (row?.id === undefined || row?.id === null || row?.id === "") anonymous.push(row)
      else byId.set(row.id, row)
    }
  }

  return [...byId.values(), ...anonymous]
}
