/**
 * Queue of the VDI reconciler's PVE writes (roadmap#285), capped per node.
 *
 * Measured on the lab (pve1, LVM-thin, 50 linked clones): fired at once they
 * took 13 s but 8 % failed (storage lock timeouts, dropped TLS connections)
 * and a protected witness call waited up to 7.3 s; two at a time per node
 * took 34 s, failed none and left the witness at 0.11 s. The cap is a
 * safety bound, not a tuning knob.
 *
 * A job is retried only when PVE may succeed on a second try: a storage lock
 * held by someone else, or a connection that dropped. Anything else (quota,
 * a VM that exists, a missing template) is final.
 */

export interface CappedJob<T> {
  node: string
  run: () => Promise<T>
}

export interface CappedOptions {
  perNode: number
  retries: number
  /** Wait before retry n (the last value repeats). */
  backoffMs: number[]
  isRetryable: (e: unknown) => boolean
  /** Asked before each job: once it says no, the jobs left are not run. */
  mayStart?: () => boolean
}

const RETRYABLE = [
  /can't lock file .* got timeout/i,
  /ECONNRESET/,
  /UNEXPECTED_EOF|unexpected eof/i,
  /socket hang up/i,
  /ETIMEDOUT/,
]

export function isRetryablePveError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e)
  return RETRYABLE.some(re => re.test(msg))
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function withRetries<T>(run: () => Promise<T>, opts: CappedOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (e) {
      if (attempt >= opts.retries || !opts.isRetryable(e)) throw e
      await sleep(opts.backoffMs[Math.min(attempt, opts.backoffMs.length - 1)] ?? 0)
    }
  }
}

/**
 * Run every job, at most `perNode` at a time on each node, nodes side by side.
 * Results come back in the order of `jobs`, as Promise.allSettled does, with
 * undefined for a job that was not started.
 */
export async function runCapped<T>(jobs: CappedJob<T>[], opts: CappedOptions): Promise<Array<PromiseSettledResult<T> | undefined>> {
  const results: Array<PromiseSettledResult<T> | undefined> = new Array(jobs.length).fill(undefined)
  const byNode = new Map<string, number[]>()
  jobs.forEach((j, i) => byNode.set(j.node, [...(byNode.get(j.node) ?? []), i]))

  const lane = async (indexes: number[]) => {
    while (indexes.length > 0 && (opts.mayStart?.() ?? true)) {
      const i = indexes.shift()!
      try {
        results[i] = { status: "fulfilled", value: await withRetries(jobs[i].run, opts) }
      } catch (reason) {
        results[i] = { status: "rejected", reason }
      }
    }
  }

  const lanes: Promise<void>[] = []
  for (const indexes of byNode.values()) {
    const cap = Math.max(1, opts.perNode)
    for (let k = 0; k < Math.min(cap, indexes.length); k++) lanes.push(lane(indexes))
  }
  await Promise.all(lanes)

  return results
}
