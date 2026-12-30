import { executeSSH } from "@/lib/ssh/exec"
import { buildApplyCommands } from "./block-applier"
import { applyTimeoutMs } from "./copy-rate"
import { createDdProgressAccumulator } from "./dd-progress"
import type { Extent } from "./extents"
import type { WarmStatus } from "./types"
import { updateJobLive, appendLog, isCancelled } from "./job-control"
import { buildEndCopyCmd, buildStopCopyCmd, COPY_STOPPED, END_COPY_TIMEOUT_MS, watchCancel } from "./cancel-watch"
import { copyFailureText, createDdExtentTracker, cursorDoneBytes, newCopyCursor, type CopyCursor } from "./copy-resume"
import { assertNodeNotRestarted } from "./node-boot"
import { type SshTarget } from "@/lib/ssh/node-endpoint-core"

// Long-running SSH operations (block apply, checksum scan) need a generous timeout.
export const APPLY_TIMEOUT_MS = 12 * 60 * 60 * 1000
// Inactivity guard for the block-apply dd (which runs with status=progress, ~1
// line/s): if no output arrives for this long the transfer has genuinely stalled,
// so fail fast instead of waiting out the 12h absolute cap. A healthy copy emits
// progress continuously and never trips it (#445).
export const APPLY_INACTIVITY_MS = 10 * 60 * 1000
// Throttle live throughput log lines so a multi-hour copy doesn't flood the job log.
export const PROGRESS_LOG_INTERVAL_MS = 30_000
// First throughput readout of an apply, after its start. A capped copy starts
// with nbdkit's credit of 2 s of its cap, and dd's average over its first
// seconds read 52 MB/s for a 20 MB/s cap (lab 16/11); at 10 s that burst only
// adds a fifth. The readout starts once the apply has run that long by the
// wall clock, or once the running dd says it has.
export const FIRST_READOUT_DELAY_MS = 10_000

/**
 * Map a phase's byte counter onto its window of the warm run's locked progress
 * scale (#502/#606): preparing_disks 0→10, full_copy 10→80, delta passes 80→95,
 * cutover/verify/attach 95→100. Monotonic across the run as long as callers hand
 * it non-decreasing byte counts and contiguous windows. A total of zero means
 * the phase has nothing to do, i.e. it is already complete.
 */
export function scaleWarmProgress(rangeStart: number, rangeEnd: number, doneBytes: number, totalBytes: number): number {
  if (totalBytes <= 0) return Math.round(rangeEnd)
  const fraction = Math.min(1, Math.max(0, doneBytes / totalBytes))
  return Math.round(rangeStart + (rangeEnd - rangeStart) * fraction)
}

/**
 * Progress windows for one disk of the checksum fallback on the locked 10→80
 * full_copy scale. Each disk gets an equal slice (span = 70/diskCount); the
 * first 30% of the slice is the checksum scan (reads only, nothing copied yet),
 * the remaining 70% is the block apply. Pure — unit-tested like scaleWarmProgress.
 */
export function checksumDiskWindows(diskIndex: number, diskCount: number): { scanStart: number; scanEnd: number; applyEnd: number } {
  const span = 70 / diskCount
  const scanStart = 10 + span * diskIndex
  return { scanStart, scanEnd: scanStart + 0.3 * span, applyEnd: 10 + span * (diskIndex + 1) }
}

/** One copy pass's slot on the locked progress scale (see scaleWarmProgress). */
export interface PassWindow {
  status: WarmStatus
  /** Persisted with each live update so a throttled flush never clobbers a
   *  finer-grained step label (e.g. `delta_2`). */
  currentStep: string
  rangeStart: number
  rangeEnd: number
}

/** Live byte bookkeeping for one pass, shared across its disks. */
export interface PassProgress extends PassWindow {
  /** Denominator: changed-extent bytes across ALL disks of the pass. */
  totalBytes: number
  /** Exact bytes from disks already fully applied (corrected per disk). */
  doneBytes: number
  /** Monotonic floor so a conservative estimate never moves the bar backwards. */
  lastPct: number
}

/**
 * The figures a finished warm run leaves on its job, the cold engines' way:
 * totalBytes is the disks' capacity, bytesTransferred what the run copied
 * over all its passes (full copy, deltas, cutover). While the run goes, both
 * stay per pass for the live readout; without this they ended on the last
 * pass, mostly 0, and the migration statistics counted nothing.
 */
export function warmFinalTransfer(capacities: number[], copiedBytes: number): { totalBytes: bigint; bytesTransferred: bigint } {
  const whole = (n: number) => BigInt(Math.max(0, Math.round(Number.isFinite(n) ? n : 0)))
  return { totalBytes: whole(capacities.reduce((s, c) => s + (c || 0), 0)), bytesTransferred: whole(copiedBytes) }
}

// Targets whose last copy failed on this side: it may still write on the node.
const unconfirmedCopies = new Set<string>()

/** Before writing a target again, make sure its failed copy is over on the node. */
async function endPreviousCopy(jobId: string, connectionId: string, nodeIp: SshTarget, dev: string): Promise<void> {
  const res = await executeSSH(connectionId, nodeIp, buildEndCopyCmd(dev), END_COPY_TIMEOUT_MS, { op: 'migration.warm' })
  if (!res.success || !res.output?.includes(COPY_STOPPED)) throw new Error(`the previous copy to ${dev} is still running on the node`)
  unconfirmedCopies.delete(`${jobId} ${dev}`)
}

// Apply a disk's changed extents to its target. buildApplyCommands splits the
// dd batch into one or more commands, each bounded so no single command
// exceeds the OS argument-length limit (see MAX_APPLY_CMD_BYTES) — a large
// change set in one command was rejected at exec and surfaced as an opaque
// "EOF" (#445). We run the commands in order and stop on the first failure,
// so the original abort-on-first-error (`set -e`) semantics hold across the
// split. `label` distinguishes the delta/full path from the checksum path.
// With a `cursor` only its remaining extents are copied, and it is left holding
// what a failure did not copy, for the next attempt (copy-resume.ts).
export async function applyExtentsWithProgress(a: {
  jobId: string; connectionId: string; nodeIp: SshTarget
  nbdDev: string; dev: string; extents: Extent[]; capacityBytes: number
  label: string; diskIndex: number; pass: PassProgress; cursor?: CopyCursor
}): Promise<void> {
  const { jobId, connectionId, nodeIp, nbdDev, dev, extents, capacityBytes, label, diskIndex, pass } = a
  // Live progress: accumulate dd's status=progress counters off the stream —
  // the pass runs one dd per extent, so the raw counter restarts at 0 with
  // every batch and the log read "copying 0.0 GB" for the whole run (#502).
  // The cumulative figure drives the job's progress/bytesTransferred within
  // the pass's window (throttled to one DB write per interval). Also feeds
  // executeSSH's inactivity guard, which resets on every byte — so a moving
  // copy is never cut off and a stalled one fails within APPLY_INACTIVITY_MS
  // instead of hanging to the 12h cap.
  const cursor = a.cursor ?? newCopyCursor(extents, capacityBytes)
  const doneBefore = pass.doneBytes + cursorDoneBytes(cursor)
  const accumulate = createDdProgressAccumulator()
  const startedAt = Date.now()
  let lastFlush = 0
  const onData = (chunk: string): void => {
    const p = accumulate(chunk)
    if (!p) return
    const now = Date.now()
    // Past the start burst: by the wall clock, or by the running dd's own account.
    if (lastFlush === 0 && now - startedAt < FIRST_READOUT_DELAY_MS && p.seconds * 1000 < FIRST_READOUT_DELAY_MS) return
    if (now - lastFlush < PROGRESS_LOG_INTERVAL_MS) return
    lastFlush = now
    const passBytes = Math.min(doneBefore + p.bytes, pass.totalBytes)
    const pct = Math.max(pass.lastPct, scaleWarmProgress(pass.rangeStart, pass.rangeEnd, passBytes, pass.totalBytes))
    pass.lastPct = pct
    // Progress first, then the log line — appendLog stamps each entry with
    // the job's current progress, which is why the lines used to read 0 (#502).
    void (async () => {
      await updateJobLive(jobId, pass.status, { currentStep: pass.currentStep, currentDisk: diskIndex, progress: pct, bytesTransferred: BigInt(passBytes), transferSpeed: `${(p.bytesPerSec / 1048576).toFixed(0)} MB/s` })
      await appendLog(jobId, `Disk ${diskIndex + 1}: copying ${(passBytes / 1073741824).toFixed(1)} GB at ${(p.bytesPerSec / 1048576).toFixed(0)} MB/s`)
    })().catch(() => {})
  }
  if (unconfirmedCopies.has(`${jobId} ${dev}`)) {
    await assertNodeNotRestarted(jobId, connectionId, nodeIp)
    await endPreviousCopy(jobId, connectionId, nodeIp, dev)
  }
  const commands = buildApplyCommands(nbdDev, dev, cursor.remaining, capacityBytes)
  for (const [i, { script, bytes, extents: commandExtents }] of commands.entries()) {
    const after = commands.slice(i + 1).flatMap(c => c.extents)
    const tracker = createDdExtentTracker(commandExtents)
    await assertNodeNotRestarted(jobId, connectionId, nodeIp)
    // The budget grows with the command's bytes: under a copy rate cap a large
    // disk takes longer than the former fixed 12 h (copy-rate.ts).
    if (isCancelled(jobId)) throw new Error("Migration cancelled")
    // A cancellation stops the running dd instead of waiting for the end of the command.
    const watch = watchCancel({ cancelled: () => isCancelled(jobId), stop: () => executeSSH(connectionId, nodeIp, buildStopCopyCmd([nbdDev]), undefined, { op: 'migration.warm' }) })
    // Until this command reports its success, the node may still be writing.
    unconfirmedCopies.add(`${jobId} ${dev}`)
    let res: Awaited<ReturnType<typeof executeSSH>>
    try {
      res = await executeSSH(connectionId, nodeIp, script, applyTimeoutMs(bytes), {
        op: 'migration.warm', inactivityMs: APPLY_INACTIVITY_MS, onData: chunk => { tracker.push(chunk); onData(chunk) },
      })
    } catch (e) {
      cursor.remaining = [...tracker.remaining(), ...after]
      throw e
    } finally {
      watch.done()
    }
    cursor.remaining = res.success ? after : [...tracker.remaining(), ...after]
    if (res.success) unconfirmedCopies.delete(`${jobId} ${dev}`)
    if (watch.fired() || isCancelled(jobId)) {
      // The copy was stopped above, and this job writes nothing more.
      unconfirmedCopies.delete(`${jobId} ${dev}`)
      throw new Error("Migration cancelled")
    }
    // Surface res.output first, like the thick-zero step does (#946). The apply
    // script redirects each dd's stderr into stdout, so the real cause ("Input/output
    // error" on the nbd source, "No space left on device" on the target) lands in
    // output, while error is only the exit status: "Exit code N" on the ssh2 path and
    // the orchestrator's "command failed: Process exited with status 1" wrapper on the
    // brokered one. Preferring error meant the brokered path NEVER showed the reason,
    // and #946 cost three round trips with the customer to recover a line we already had.
    if (!res.success) throw new Error(`${label} on disk ${diskIndex + 1}: ${copyFailureText(res.output || "", res.error)}`)
  }
}
