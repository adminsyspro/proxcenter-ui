import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { copyFailureText, createDdExtentTracker, newCopyCursor, runCopyWithResume, RESUME_MIN_PROGRESS_BYTES, type CopyCursor } from "./copy-resume"
import { cancelWarmMigrationJob, registerJob, requestWarmCutover, unregisterJob } from "./job-control"

/**
 * roadmap#315: a network cut during the full copy of a warm migration failed
 * the whole job. The copy now resumes with the extents that are not done.
 */

const MiB = 1024 * 1024
const GiB = 1024 * MiB

/** What dd prints for one finished (or failed) copy of `bytes`. */
const summary = (bytes: number) => `${Math.floor(bytes / (4 * MiB))}+0 records in\n${Math.floor(bytes / (4 * MiB))}+0 records out\n${bytes} bytes (1 MB, 1 MiB) copied, 1.5 s, 10 MB/s\n`
const progress = (bytes: number) => `\r${bytes} bytes (1 MB, 1 MiB) copied, 1 s, 10 MB/s`

describe("createDdExtentTracker", () => {
  const extents = [{ offset: 0, length: 8 * MiB }, { offset: 100 * MiB, length: 40 * MiB }, { offset: 200 * MiB, length: 4 * MiB }]

  it("keeps every extent when nothing was reported", () => {
    expect(createDdExtentTracker(extents).remaining()).toEqual(extents)
  })

  it("drops finished extents and cuts the one the failed dd was on", () => {
    const t = createDdExtentTracker(extents)
    t.push(summary(8 * MiB))
    t.push(progress(12 * MiB))
    t.push(`\ndd: error reading '/dev/nbd0': Input/output error\n${summary(14 * MiB)}`)
    expect(t.remaining()).toEqual([{ offset: 114 * MiB, length: 26 * MiB }, extents[2]])
  })

  it("counts the last progress line of a dd that never reported its end", () => {
    const t = createDdExtentTracker(extents)
    t.push(summary(8 * MiB) + progress(4 * MiB) + progress(20 * MiB))
    expect(t.remaining()[0]).toEqual({ offset: 120 * MiB, length: 20 * MiB })
  })

  it("rounds a partial block down so nothing is skipped", () => {
    const t = createDdExtentTracker([{ offset: 0, length: 8 * MiB }])
    t.push(progress(3 * MiB + 4096))
    expect(t.remaining()).toEqual([{ offset: 3 * MiB, length: 5 * MiB }])
  })

  it("reads figures split between two chunks", () => {
    const t = createDdExtentTracker(extents)
    const text = summary(8 * MiB) + summary(40 * MiB)
    for (const c of text) t.push(c)
    expect(t.remaining()).toEqual([extents[2]])
  })

  it("never lets a later dd vouch for an extent that ended short", () => {
    const t = createDdExtentTracker(extents)
    t.push(summary(4 * MiB) + summary(40 * MiB) + summary(4 * MiB))
    expect(t.remaining()).toEqual([{ offset: 4 * MiB, length: 4 * MiB }, extents[1], extents[2]])
  })

  it("reports nothing left once every dd ended", () => {
    const t = createDdExtentTracker(extents)
    t.push(summary(8 * MiB) + summary(40 * MiB) + summary(4 * MiB))
    expect(t.remaining()).toEqual([])
  })
})

describe("copyFailureText", () => {
  it("keeps dd's error and drops its progress lines", () => {
    const out = `${progress(4 * MiB)}${progress(8 * MiB)}\ndd: error reading '/dev/nbd0': Input/output error\n${summary(8 * MiB)}`
    expect(copyFailureText(out)).toBe("dd: error reading '/dev/nbd0': Input/output error")
  })

  it("falls back to the raw text when there is only progress", () => {
    expect(copyFailureText("plain failure")).toBe("plain failure")
    expect(copyFailureText(progress(4 * MiB))).toContain("bytes")
  })

  it("gives the exit reason when dd left nothing but progress, as when a signal killed it", () => {
    expect(copyFailureText(progress(4 * MiB), "Killed by signal SIGTERM")).toBe("Killed by signal SIGTERM")
    expect(copyFailureText("dd: error reading '/dev/nbd0'", "Exit code 1")).toBe("dd: error reading '/dev/nbd0'")
    expect(copyFailureText("", "SSH connection lost")).toBe("SSH connection lost")
  })
})

describe("runCopyWithResume", () => {
  const JOB = "job-copy-resume"
  let row: Record<string, any>
  const prisma = { migrationJob: {
    findUnique: vi.fn(async () => row),
    update: vi.fn(async ({ data }: any) => { Object.assign(row, data); return row }),
    updateMany: vi.fn(async () => ({ count: 1 })),
  } }
  const logs = () => (row.logs as { msg: string; level: string }[])
  let cursor: CopyCursor

  beforeEach(async () => {
    vi.useFakeTimers()
    row = { status: "full_copy", logs: [], progress: 20, cutoverRequestedAt: null, forcePowerOffRequestedAt: null, rootChoice: null }
    cursor = newCopyCursor([{ offset: 0, length: 10 * GiB }], 10 * GiB)
    await registerJob(JOB, prisma)
  })
  afterEach(() => { unregisterJob(JOB); vi.useRealTimers() })

  const start = (run: () => Promise<void>) => runCopyWithResume({ jobId: JOB, label: "Disk 1: full copy", cursor: () => cursor, run }).then(() => null, (e: Error) => e)

  it("runs once and logs nothing when the copy goes through", async () => {
    const run = vi.fn(async () => {})
    expect(await start(run)).toBeNull()
    expect(run).toHaveBeenCalledTimes(1)
    expect(logs()).toHaveLength(0)
  })

  it("resumes after a minute and says what is kept", async () => {
    const run = vi.fn(async () => {})
      .mockImplementationOnce(async () => { cursor.remaining = [{ offset: 4 * GiB, length: 6 * GiB }]; throw new Error("dd: error reading '/dev/nbd0': Input/output error") })
    const done = start(run)
    await vi.advanceTimersByTimeAsync(59_000)
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await done).toBeNull()
    expect(run).toHaveBeenCalledTimes(2)
    expect(logs()[0]).toMatchObject({ level: "warn" })
    expect(logs()[0].msg).toBe("Disk 1: full copy interrupted (attempt 1 of 5): dd: error reading '/dev/nbd0': Input/output error. The 4.0 GB already copied are kept; resuming in 60s with the 6.0 GB left")
  })

  it("gives up after five failures in a row", async () => {
    const run = vi.fn(async () => { throw new Error("no route to host") })
    const done = start(run)
    await vi.advanceTimersByTimeAsync(5 * 61_000)
    expect((await done)?.message).toBe("Disk 1: full copy failed 5 times in a row, last error: no route to host")
    expect(run).toHaveBeenCalledTimes(5)
  })

  it("starts counting again when an attempt really moved the copy forward", async () => {
    let left = 10 * GiB
    const run = vi.fn(async () => {
      if (run.mock.calls.length > 8) return
      left -= RESUME_MIN_PROGRESS_BYTES
      cursor.remaining = [{ offset: 10 * GiB - left, length: left }]
      throw new Error("Input/output error")
    })
    const done = start(run)
    await vi.advanceTimersByTimeAsync(9 * 61_000)
    expect(await done).toBeNull()
    expect(run).toHaveBeenCalledTimes(9)
  })

  it("stops waiting within a second when the migration is cancelled", async () => {
    const run = vi.fn(async () => { throw new Error("Input/output error") })
    const done = start(run)
    await vi.advanceTimersByTimeAsync(5_000)
    cancelWarmMigrationJob(JOB)
    await vi.advanceTimersByTimeAsync(1_100)
    expect((await done)?.message).toBe("Migration cancelled")
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("keeps waiting when a cutover is requested: nothing can be cut over yet", async () => {
    const run = vi.fn(async () => {}).mockRejectedValueOnce(new Error("Input/output error"))
    const done = start(run)
    await vi.advanceTimersByTimeAsync(5_000)
    requestWarmCutover(JOB)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(55_000)
    expect(await done).toBeNull()
  })

  it.each([
    "dd: error writing '/dev/r177/vm-1-disk-0': Input/output error",
    "dd: error writing '/dev/r177/vm-1-disk-0': No space left on device",
    "dd: failed to open '/dev/r177/vm-1-disk-0': No such file or directory",
  ])("does not retry a failure of the target: %s", async msg => {
    const run = vi.fn(async () => { throw new Error(msg) })
    expect((await start(run))?.message).toBe(msg)
    expect(run).toHaveBeenCalledTimes(1)
  })
})
