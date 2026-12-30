// What one API token may spend through the MCP tools (roadmap#284). An
// external agent has no question to count on, unlike the in-app assistant, and
// may loop. Measured on a 3-node cluster: unbounded, four parallel calls took
// a pvedaemon read from 95 to 690 ms (p95); 60 reads a minute leave no trace.
//
// In-process like the token rate limit: under control-plane HA each node
// counts on its own (accepted there for the same reason).
import { ToolBudgetError, type ToolBudget } from "@/lib/tools/types"

/** Proxmox reads per minute, per token and per cluster. */
export const PVE_READS_PER_MIN = 60
/** Reads that may leave at once: the maintenance state of 12 hosts is 36. */
export const PVE_READS_BURST = 40
/** A CVE scan runs over SSH on every host of a cluster; its answer is kept 6 h. */
export const CVE_SCAN_INTERVAL_MS = 5 * 60_000

/** Tool calls per minute and per token, whatever they read: an assistant answering a person makes a few. */
export const TOOL_CALLS_PER_MIN = 60
export const TOOL_CALLS_BURST = 60

const IDLE_MS = 10 * 60_000

type Bucket = { tokens: number; at: number }

const buckets = new Map<string, Bucket>()
const scans = new Map<string, number>()
let lastSweepAt = 0

function sweep(now: number): void {
  if (now - lastSweepAt < IDLE_MS) return
  lastSweepAt = now
  // Only a read bucket goes into debt; it leaves once the debt is repaid.
  for (const [key, { tokens, at }] of buckets) {
    if (now - at > IDLE_MS && tokens + ((now - at) * PVE_READS_PER_MIN) / 60_000 >= 0) buckets.delete(key)
  }
  for (const [key, at] of scans) if (now - at > CVE_SCAN_INTERVAL_MS) scans.delete(key)
}

const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000))

/** The bucket of `key`, with what it earned since it was last looked at. */
function refill(key: string, perMin: number, burst: number, now: number): Bucket {
  sweep(now)
  const known = buckets.get(key)
  const tokens = known ? Math.min(burst, known.tokens + ((now - known.at) * perMin) / 60_000) : burst
  const bucket = { tokens, at: now }
  buckets.set(key, bucket)
  return bucket
}

/** Take `n` from the bucket, all or nothing: 0, or the milliseconds until it holds them. */
function take(key: string, n: number, perMin: number, burst: number, now: number): number {
  const bucket = refill(key, perMin, burst, now)
  if (bucket.tokens < n) return ((n - bucket.tokens) * 60_000) / perMin
  bucket.tokens -= n
  return 0
}

/**
 * Seconds to wait before the token may call a tool again, 0 when it may now.
 * Each call reads the inventory and writes an audit row, whatever the tool.
 */
export function toolCallWait(tokenId: string, now: number = Date.now()): number {
  const wait = take(`${tokenId}|calls`, 1, TOOL_CALLS_PER_MIN, TOOL_CALLS_BURST, now)
  return wait > 0 ? seconds(wait) : 0
}

/** Whether a "too often" refusal goes to the audit log: the first one, then one a minute. */
export function auditsRefusal(tokenId: string, now: number = Date.now()): boolean {
  return take(`${tokenId}|refusals`, 1, 1, 1, now) === 0
}

/** The budget of one tool call; what it draws on is shared by every call of the token. */
export function toolBudget(tokenId: string, clock: () => number = Date.now): ToolBudget {
  const readKey = (connId: string) => `${tokenId}|${connId}`
  const budget: ToolBudget = {
    reserve(connId, reads) {
      const wait = take(readKey(connId), reads, PVE_READS_PER_MIN, PVE_READS_BURST, clock())
      if (wait > 0) refuse(`This token has read this cluster too often in the last minute. Try again in ${seconds(wait)} s.`)
    },
    charge(connId, reads) {
      const bucket = refill(readKey(connId), PVE_READS_PER_MIN, PVE_READS_BURST, clock())
      bucket.tokens -= reads
    },
    reserveScan() {
      const now = clock()
      sweep(now)
      const last = scans.get(tokenId)
      if (last !== undefined && now - last < CVE_SCAN_INTERVAL_MS) {
        refuse(`A CVE scan was started less than ${CVE_SCAN_INTERVAL_MS / 60_000} minutes ago. Another one can start in ${seconds(CVE_SCAN_INTERVAL_MS - (now - last))} s.`)
      }
      scans.set(tokenId, now)
    },
  }
  function refuse(message: string): never {
    const error = new ToolBudgetError(message)
    budget.refusal ??= error
    throw error
  }
  return budget
}

/** @internal test hook */
export function _resetToolBudgets(): void {
  buckets.clear()
  scans.clear()
  lastSweepAt = 0
}
