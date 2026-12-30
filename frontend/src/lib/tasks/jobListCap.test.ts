import { describe, expect, it } from "vitest"

import { HOST_DRAIN_JOB_TYPE } from "./hostDrainRows"
import { ACTIVE_JOB_STATUSES, capJobHistory, dedupeById, limitKeepingInProgress } from "./jobListCap"

const row = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, status, type: "drs", ...extra })

describe("capJobHistory (roadmap#287)", () => {
  it("keeps a running row that 50 newer rows would have pushed out", () => {
    const newer = Array.from({ length: 60 }, (_, i) => row(`done-${i}`, "success"))
    const capped = capJobHistory([...newer, row("long", "running")], 50)

    expect(capped.map(j => j.id)).toContain("long")
    expect(capped).toHaveLength(51)
  })

  it("lists the active rows first, then the history newest first", () => {
    const jobs = [row("h1", "success"), row("a1", "running"), row("h2", "failed"), row("a2", "pending")]

    expect(capJobHistory(jobs, 50).map(j => j.id)).toEqual(["a1", "a2", "h1", "h2"])
  })

  it("caps the history only, whatever the number of active rows", () => {
    const active = Array.from({ length: 70 }, (_, i) => row(`a${i}`, i % 2 ? "queued" : "paused"))
    const history = Array.from({ length: 70 }, (_, i) => row(`h${i}`, "cancelled"))
    const capped = capJobHistory([...history, ...active], 50)

    expect(capped.filter(j => j.id.startsWith("a"))).toHaveLength(70)
    expect(capped.filter(j => j.id.startsWith("h")).map(j => j.id)).toEqual(history.slice(0, 50).map(j => j.id))
  })

  it("keeps the whole history when the limit is not a positive number", () => {
    const jobs = Array.from({ length: 80 }, (_, i) => row(`h${i}`, "success"))

    expect(capJobHistory(jobs, 0)).toHaveLength(80)
    expect(capJobHistory(jobs, Number.NaN)).toHaveLength(80)
  })

  it("treats a pending guest of an ended drain as history, not as a task in progress", () => {
    const guest = (drainId: string, vmid: number) =>
      row(`${drainId}#vm${vmid}`, "pending", { type: HOST_DRAIN_JOB_TYPE, metadata: { drainId } })
    // Newest first: 50 finished rows, then the two drains, older.
    const jobs = [
      ...Array.from({ length: 50 }, (_, i) => row(`newer-${i}`, "success")),
      row("d-live", "running", { type: HOST_DRAIN_JOB_TYPE, metadata: {} }),
      guest("d-live", 102),
      row("d-done", "cancelled", { type: HOST_DRAIN_JOB_TYPE, metadata: {} }),
      guest("d-done", 101),
    ]
    const ids = capJobHistory(jobs, 50).map(j => j.id)

    expect(ids.slice(0, 2)).toEqual(["d-live", "d-live#vm102"])
    expect(ids).not.toContain("d-done#vm101")
  })

  it("keeps a pending drain guest whose drain row is not listed", () => {
    const orphan = row("d-x#vm7", "pending", { type: HOST_DRAIN_JOB_TYPE, metadata: { drainId: "d-x" } })

    expect(capJobHistory([orphan], 1)[0].id).toBe("d-x#vm7")
  })

  it("counts every in-progress status of the sources as active", () => {
    expect([...ACTIVE_JOB_STATUSES].sort()).toEqual(["paused", "pending", "queued", "running"])
  })
})

describe("dedupeById", () => {
  it("lists each id once, the later read winning, and keeps rows without id", () => {
    const merged = dedupeById(
      [{ id: "m1", status: "running" }, { id: "m2", status: "completed" }, { id: "", status: "x" }],
      [{ id: "m1", status: "completed" }, { id: "m3", status: "running" }],
    )

    expect(merged).toEqual([
      { id: "m1", status: "completed" },
      { id: "m2", status: "completed" },
      { id: "m3", status: "running" },
      { id: "", status: "x" },
    ])
  })
})

describe("limitKeepingInProgress", () => {
  const items = ["h1", "r1", "h2", "h3", "r2", "h4"]
  const running = (s: string) => s.startsWith("r")

  it("keeps every item in progress plus the first `limit` others, in order", () => {
    expect(limitKeepingInProgress(items, 2, running)).toEqual(["h1", "r1", "h2", "r2"])
  })

  it("keeps everything when the limit is not a positive number", () => {
    expect(limitKeepingInProgress(items, 0, running)).toEqual(items)
    expect(limitKeepingInProgress(items, Number.NaN, running)).toEqual(items)
  })
})
