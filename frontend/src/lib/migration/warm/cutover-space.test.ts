import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./conversion-space", async importOriginal => ({ ...(await importOriginal<typeof import("./conversion-space")>()), probeConversionSpace: vi.fn() }))
vi.mock("./job-control", () => ({ appendLog: vi.fn(async () => {}), isCutoverRequested: vi.fn(() => false), withdrawCutoverRequest: vi.fn(async () => {}) }))
vi.mock("./hold-slot", () => ({ holdBetweenPasses: vi.fn(async () => "pass") }))
vi.mock("./sync-interval-source", () => ({ resolveSyncIntervalSec: vi.fn(async () => 900) }))

import { probeConversionSpace } from "./conversion-space"
import { createCutoverSpaceGate } from "./cutover-space"
import { holdBetweenPasses } from "./hold-slot"
import { appendLog, isCutoverRequested, withdrawCutoverRequest } from "./job-control"

const GiB = 1024 ** 3
const SHORT = { ok: false, dir: "/var/tmp" as const, freeBytes: 0, requiredBytes: 2 * GiB }
const ROOM = { ok: true, dir: "/var/tmp" as const, freeBytes: 9 * GiB, requiredBytes: 2 * GiB }
const probe = vi.mocked(probeConversionSpace)
const logs = () => vi.mocked(appendLog).mock.calls.map(c => c[1])
let converts = true
const gate = () => createCutoverSpaceGate({ jobId: "j1", connectionId: "c1", nodeIp: "10.0.0.1", wantsConversion: async () => converts, sourceConnectionId: "s1" })

beforeEach(() => {
  vi.clearAllMocks()
  converts = true
  vi.mocked(isCutoverRequested).mockReturnValue(false)
})

describe("the space gate of a warm cutover", () => {
  it("lets the cutover go when there is room, or when the node did not say", async () => {
    probe.mockResolvedValueOnce(ROOM).mockResolvedValueOnce(undefined)
    expect(await gate().mayCutOver("operator")).toBe(true)
    expect(await gate().mayCutOver("engine")).toBe(true)
    expect(appendLog).not.toHaveBeenCalled()
  })

  it("asks nothing of the node for a cutover without conversion", async () => {
    converts = false
    probe.mockResolvedValue(SHORT)
    expect(await gate().mayCutOver("operator")).toBe(true)
    expect(probe).not.toHaveBeenCalled()
  })

  it("takes an operator's request back and says what to free", async () => {
    probe.mockResolvedValue(SHORT)
    expect(await gate().mayCutOver("operator")).toBe(false)
    expect(withdrawCutoverRequest).toHaveBeenCalledWith("j1")
    expect(holdBetweenPasses).not.toHaveBeenCalled()
    expect(logs()).toEqual(['Cutover not started: /var/tmp on the target node has 0 MB free and the guest conversion needs 2.0 GB. The source VM stays on and the replication goes on. Free up space there and click "Cutover now" again, or clear the guest conversion in that dialog'])
  })

  it("holds an automatic cutover, says so once, and ends the wait as soon as there is room", async () => {
    probe.mockResolvedValue(SHORT)
    const g = gate()
    expect(await g.mayCutOver("engine")).toBe(false)
    expect(await g.mayCutOver("engine")).toBe(false)
    expect(logs()).toHaveLength(1)
    expect(logs()[0]).toMatch(/^Cutover on hold: \/var\/tmp on the target node has 0 MB free/)
    expect(withdrawCutoverRequest).not.toHaveBeenCalled()
    const interval = vi.mocked(holdBetweenPasses).mock.calls[0][1] as () => Promise<number>
    expect(await interval()).toBe(900)
    probe.mockResolvedValue(ROOM)
    expect(await interval()).toBe(0)
  })

  it("warns before the copy, and only when it is short", async () => {
    probe.mockResolvedValueOnce(ROOM).mockResolvedValueOnce(SHORT)
    await gate().warnBeforeCopy()
    expect(appendLog).not.toHaveBeenCalled()
    await gate().warnBeforeCopy()
    expect(logs()).toEqual(["/var/tmp on the target node has 0 MB free and the guest conversion needs 2.0 GB. The copy starts anyway, but the cutover will not stop the source VM until there is room there"])
  })

  it("treats a click made while the engine decides as the operator's", async () => {
    probe.mockResolvedValue(SHORT)
    vi.mocked(isCutoverRequested).mockReturnValue(true)
    expect(await gate().mayCutOver("engine")).toBe(false)
    expect(withdrawCutoverRequest).toHaveBeenCalled()
    expect(holdBetweenPasses).not.toHaveBeenCalled()
  })
})
