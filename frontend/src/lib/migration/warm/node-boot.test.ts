import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/ssh/exec", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/ssh/exec")>()
  return { ...actual, executeSSH: vi.fn() }
})
vi.mock("./job-control", async (importActual) => {
  const actual = await importActual<typeof import("./job-control")>()
  return { ...actual, updateJobLive: vi.fn(async () => {}), appendLog: vi.fn(async () => {}) }
})

import { executeSSH } from "@/lib/ssh/exec"
import { applyExtentsWithProgress, type PassProgress } from "./apply"
import { runCopyWithResume } from "./copy-resume"
import { runDeltaPassWithRetry } from "./job-control"
import { catchUpBeforeCutover } from "./catch-up"
import { withReaderLog } from "./vddk-reader"
import { assertNodeNotRestarted, dropStaleMappings, forgetNodeBoot, NODE_BOOT_CMD, NODE_BOOT_READ_RETRY_MS, NodeRestartedError, rememberNodeBoot } from "./node-boot"

const JOB = "job-boot"
const BOOT_A = "0f3c1a52-6d1e-4b7a-9c55-1f2e3d4c5b6a"
const BOOT_B = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
const MiB = 1024 * 1024

let boot: { success: boolean; output?: string; error?: string }
let failCopy = false
const commands = () => vi.mocked(executeSSH).mock.calls.map(c => c[2])
const pass = (): PassProgress => ({ status: "full_copy", currentStep: "full_copy", rangeStart: 10, rangeEnd: 80, totalBytes: 4 * MiB, doneBytes: 0, lastPct: 10 })
const copy = () => applyExtentsWithProgress({
  jobId: JOB, connectionId: "c1", nodeIp: "10.0.0.1", nbdDev: "/dev/nbd0", dev: "/dev/rbd3",
  extents: [{ offset: 0, length: 4 * MiB }], capacityBytes: 4 * MiB, label: "block apply failed", diskIndex: 0, pass: pass(),
})

beforeEach(() => {
  boot = { success: true, output: `${BOOT_A}\n` }
  failCopy = false
  vi.mocked(executeSSH).mockReset().mockImplementation(async (_c, _n, cmd: string) => {
    if (cmd === NODE_BOOT_CMD) return boot as any
    if (cmd.includes("dd if=") && failCopy) return { success: false, error: "SSH connection lost" } as any
    return { success: true, output: "copy-stopped" } as any
  })
})
afterEach(() => { forgetNodeBoot(JOB); vi.useRealTimers() })

describe("a node restart during a warm migration", () => {
  it("writes to the target while the node has not restarted", async () => {
    await rememberNodeBoot(JOB, "c1", "10.0.0.1")
    await copy()
    expect(commands().filter(c => c.includes("dd if="))).toHaveLength(1)
  })

  it("writes nothing once the node restarted: the device may be another VM's disk", async () => {
    await rememberNodeBoot(JOB, "c1", "10.0.0.1")
    boot = { success: true, output: BOOT_B }
    await expect(copy()).rejects.toBeInstanceOf(NodeRestartedError)
    expect(commands().every(c => c === NODE_BOOT_CMD)).toBe(true)
  })

  it("does not even stop the previous copy after a restart: that device may be in use by another job", async () => {
    await rememberNodeBoot(JOB, "c1", "10.0.0.1")
    failCopy = true
    await expect(copy()).rejects.toThrow("SSH connection lost")
    boot = { success: true, output: BOOT_B }
    vi.mocked(executeSSH).mockClear()
    await expect(copy()).rejects.toBeInstanceOf(NodeRestartedError)
    expect(commands().every(c => c === NODE_BOOT_CMD)).toBe(true)
  })

  it("reports an unreachable node as an ordinary failure, which is retried", async () => {
    await rememberNodeBoot(JOB, "c1", "10.0.0.1")
    boot = { success: false, error: "connect ETIMEDOUT" }
    vi.useFakeTimers()
    const p = assertNodeNotRestarted(JOB, "c1", "10.0.0.1").catch(e => e)
    await vi.advanceTimersByTimeAsync(3 * NODE_BOOT_READ_RETRY_MS)
    const err = await p
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(NodeRestartedError)
    expect(err.message).toContain("connect ETIMEDOUT")
  })

  it("refuses to start without the node's boot id", async () => {
    boot = { success: true, output: "" }
    vi.useFakeTimers()
    const p = expect(rememberNodeBoot(JOB, "c1", "10.0.0.1")).rejects.toThrow(/boot id/)
    await vi.advanceTimersByTimeAsync(3 * NODE_BOOT_READ_RETRY_MS)
    await p
  })

  // The final pass runs with the source stopped and is not retried: one slow
  // answer of a loaded node must not fail the cutover.
  it("reads the boot id again after one failed answer", async () => {
    await rememberNodeBoot(JOB, "c1", "10.0.0.1")
    vi.useFakeTimers()
    vi.mocked(executeSSH).mockResolvedValueOnce({ success: false, error: "SSH connection timeout (30s)" } as any)
    const p = expect(assertNodeNotRestarted(JOB, "c1", "10.0.0.1")).resolves.toBeUndefined()
    await vi.advanceTimersByTimeAsync(NODE_BOOT_READ_RETRY_MS)
    await p
  })

  it("finds the boot id among other lines of the answer", async () => {
    boot = { success: true, output: `sudo: unable to resolve host pve1\n${BOOT_A}\n` }
    await rememberNodeBoot(JOB, "c1", "10.0.0.1")
    boot = { success: true, output: BOOT_A }
    await expect(assertNodeNotRestarted(JOB, "c1", "10.0.0.1")).resolves.toBeUndefined()
  })

  it("does not go on to stop the source when the catch-up sync finds the restart", async () => {
    await expect(catchUpBeforeCutover(JOB, undefined, async () => { throw new NodeRestartedError() })).rejects.toBeInstanceOf(NodeRestartedError)
  })

  it("keeps its type through the reader log, whatever nbdkit logged", async () => {
    vi.mocked(executeSSH).mockResolvedValue({ success: true, output: "nbdkit: error: read failed" } as any)
    const e = new NodeRestartedError()
    expect(await withReaderLog("c1", "10.0.0.1", { logFile: "/tmp/x.log" } as any, e)).toBe(e)
  })

  it("forgets the RBD mappings of the previous boot, so that the cleanup does not unmap another VM's disk", async () => {
    await rememberNodeBoot(JOB, "c1", "10.0.0.1")
    const vols = [{ rbdMapped: true }, {}]
    await dropStaleMappings(JOB, "c1", "10.0.0.1", vols)
    expect(vols[0].rbdMapped).toBe(true)
    boot = { success: true, output: BOOT_B }
    await dropStaleMappings(JOB, "c1", "10.0.0.1", vols)
    expect(vols[0].rbdMapped).toBe(false)
  })

  it("ends the full copy at once instead of trying again", async () => {
    const run = vi.fn(async () => { throw new NodeRestartedError() })
    await expect(runCopyWithResume({ jobId: JOB, label: "Disk 1: full copy", cursor: () => null, run })).rejects.toBeInstanceOf(NodeRestartedError)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("ends a delta pass at once instead of trying again", async () => {
    const run = vi.fn(async () => { throw new NodeRestartedError() })
    await expect(runDeltaPassWithRetry(JOB, "Delta pass 1", run)).rejects.toBeInstanceOf(NodeRestartedError)
    expect(run).toHaveBeenCalledTimes(1)
  })
})
