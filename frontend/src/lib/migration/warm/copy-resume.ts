import { normalizeExtents, type Extent } from "./extents"
import { appendLog, isCancelled } from "./job-control"
import { NodeRestartedError } from "./node-boot"

/**
 * Resuming a full copy after a network cut (roadmap#315).
 *
 * The full copy reads a snapshot that does not change, so a copy cut half way
 * can go on where it stopped as long as that snapshot is kept: only the extents
 * that were not written yet are read again, through a new reader. A delta pass
 * does not come here, it starts again from its last baseline
 * (runDeltaPassWithRetry), and the cutover pass never waits: the guest is off.
 */

/** Alignment of the extents the block applier writes (see buildApplyCommands). */
const ALIGNMENT = 1024 * 1024

export const FULL_COPY_MAX_ATTEMPTS = 5
export const FULL_COPY_RETRY_DELAY_MS = 60 * 1000
/**
 * What an attempt has to copy for the count of failures in a row to start
 * again. A link that drops once an hour must not end a two-day copy on its
 * fifth cut, while a source that fails on its first blocks must.
 */
export const RESUME_MIN_PROGRESS_BYTES = 256 * 1024 * 1024

/** What is left to copy of one disk, across the attempts. */
export interface CopyCursor {
  /** Extents not written yet, aligned and in order. */
  remaining: Extent[]
  readonly totalBytes: number
}

export function sumExtents(extents: Extent[]): number {
  return extents.reduce((s, e) => s + e.length, 0)
}

export function newCopyCursor(extents: Extent[], capacityBytes: number): CopyCursor {
  const remaining = normalizeExtents(extents, ALIGNMENT, capacityBytes)
  return { remaining, totalBytes: sumExtents(remaining) }
}

/** Bytes of the disk already written. */
export function cursorDoneBytes(c: CopyCursor): number {
  return c.totalBytes - sumExtents(c.remaining)
}

// A dd counter, with the "records out" line that only its final summary has.
const DD_COUNTER_RE = /(records out\s+)?(?<!\d)(\d+) bytes (?:\([^)]*\) )?copied,/g
/** Enough for the longest dd line; what is kept only has to complete a split one. */
const TAIL_CHARS = 4096

/**
 * Follow the dd commands that copy `extents` one after the other, from what they
 * print, to know what is left when one of them fails. dd writes in order and
 * with O_DIRECT, so the bytes it reports are on the target. A figure that was
 * never received only means copying a little more again.
 */
export function createDdExtentTracker(extents: Extent[]): { push: (chunk: string) => void; remaining: () => Extent[] } {
  let tail = ""
  let index = 0   // extent the running dd copies
  let current = 0 // bytes of it already written
  let short = false
  return {
    push(chunk) {
      tail += chunk
      let end = 0
      for (const m of tail.matchAll(DD_COUNTER_RE)) {
        end = m.index + m[0].length
        if (short || index >= extents.length) continue
        current = Math.max(current, Number(m[2]))
        if (!m[1]) continue
        // The dd ended. Short of its extent, it failed: nothing after it counts.
        if (current < extents[index].length) { short = true; continue }
        index++
        current = 0
      }
      tail = tail.slice(end).slice(-TAIL_CHARS)
    },
    remaining() {
      if (index >= extents.length) return []
      const e = extents[index]
      const start = Math.max(e.offset, Math.floor((e.offset + Math.min(current, e.length)) / ALIGNMENT) * ALIGNMENT)
      const left = e.offset + e.length - start
      return [...(left > 0 ? [{ offset: start, length: left }] : []), ...extents.slice(index + 1)]
    },
  }
}

/** A failed copy's output without dd's counters, which hide its error in the job log. */
export function copyFailureText(output: string, reason = ""): string {
  const lines = output.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean)
  const kept = lines.filter(l => !/^\d+ bytes .*copied,/.test(l) && !/^\d+\+\d+ records (in|out)$/.test(l))
  return kept.length > 0 ? kept.join("\n") : reason || output.trim()
}

/** dd failed on the target, not on the source: waiting for the network does not help. */
function isTargetFailure(msg: string): boolean {
  return /dd: (?:error writing|failed to open '(?!\/dev\/nbd))/.test(msg)
}

/** Wait before an attempt. Only a cancellation ends it early: a cutover request has nothing to switch over to yet. */
async function sleepUnlessCancelled(jobId: string, ms: number): Promise<void> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (isCancelled(jobId)) throw new Error("Migration cancelled")
    await new Promise(r => setTimeout(r, Math.max(1, Math.min(1000, until - Date.now()))))
  }
  if (isCancelled(jobId)) throw new Error("Migration cancelled")
}

const gb = (bytes: number) => (bytes / 1073741824).toFixed(1)

/**
 * Copy one disk of a full copy, starting again after a failure with what is
 * left. `run` opens its own reader and shortens the cursor as it copies;
 * `cursor` is null while the extents are not known yet (checksum scan).
 */
export async function runCopyWithResume(a: {
  jobId: string; label: string; cursor: () => CopyCursor | null; run: () => Promise<void>
}): Promise<void> {
  const { jobId, label } = a
  const doneBytes = () => { const c = a.cursor(); return c ? cursorDoneBytes(c) : 0 }
  let attempt = 0
  let doneBefore = doneBytes()
  for (;;) {
    try {
      return await a.run()
    } catch (e) {
      if (isCancelled(jobId)) throw new Error("Migration cancelled", { cause: e })
      const msg = e instanceof Error ? e.message : String(e)
      if (e instanceof NodeRestartedError || isTargetFailure(msg)) throw e
      const done = doneBytes()
      attempt = done - doneBefore >= RESUME_MIN_PROGRESS_BYTES ? 1 : attempt + 1
      doneBefore = done
      if (attempt >= FULL_COPY_MAX_ATTEMPTS) {
        throw new Error(`${label} failed ${attempt} times in a row, last error: ${msg}`, { cause: e })
      }
      const cursor = a.cursor()
      const wait = Math.round(FULL_COPY_RETRY_DELAY_MS / 1000)
      const next = cursor && done > 0
        ? `The ${gb(done)} GB already copied are kept; resuming in ${wait}s with the ${gb(cursor.totalBytes - done)} GB left`
        : `Trying again in ${wait}s`
      await appendLog(jobId, `${label} interrupted (attempt ${attempt} of ${FULL_COPY_MAX_ATTEMPTS}): ${msg}. ${next}`, "warn")
      await sleepUnlessCancelled(jobId, FULL_COPY_RETRY_DELAY_MS)
    }
  }
}
