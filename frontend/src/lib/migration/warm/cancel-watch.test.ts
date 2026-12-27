import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { spawn, spawnSync } from "node:child_process"

import { buildEndCopyCmd, buildStopCopyCmd, COPY_STOPPED, watchCancel } from "./cancel-watch"

describe("buildStopCopyCmd", () => {
  // The patterns start with a one-character class so pkill never matches the
  // shell that runs them; dd is matched on its device, the scan loop on its marker.
  it("stops the dd reading a device and the checksum loop scanning it", () => {
    expect(buildStopCopyCmd(["/dev/nbd3"])).toBe("pkill -f '[s]can=.?/dev/nbd3([^0-9]|$)' 2>/dev/null; pkill -f '[d]d if=/dev/nbd3 ' 2>/dev/null; true")
  })

  it("leaves out a device path that is not a plain path", () => {
    expect(buildStopCopyCmd(["/dev/nbd1", "/dev/x;reboot", "/dev/r177/vm-120-disk-1"])).toBe(
      "pkill -f '[s]can=.?/dev/nbd1([^0-9]|$)' 2>/dev/null; pkill -f '[d]d if=/dev/nbd1 ' 2>/dev/null; " +
      "pkill -f '[s]can=.?/dev/r177/vm-120-disk-1([^0-9]|$)' 2>/dev/null; pkill -f '[d]d if=/dev/r177/vm-120-disk-1 ' 2>/dev/null; true",
    )
  })
})

describe("buildEndCopyCmd", () => {
  it("matches the dd writing the target and the shell that chains them, never itself", () => {
    const cmd = buildEndCopyCmd("/dev/r177/vm-1-disk-0")
    const pattern = /^p="([^"]+)"/.exec(cmd)![1]
    const re = new RegExp(pattern)
    expect(re.test("dd if=/dev/nbd0 of=/dev/r177/vm-1-disk-0 bs=4194304")).toBe(true)
    expect(re.test("sh -c set -e\ndd if='/dev/nbd12' of='/dev/r177/vm-1-disk-0' bs=4194304")).toBe(true)
    expect(re.test("dd if=/dev/nbd0 of=/dev/r177/vm-1-disk-01 bs=4194304")).toBe(false)
    expect(re.test("dd if=/dev/zero of=/dev/r177/vm-1-disk-0 bs=4194304")).toBe(false)
    expect(re.test(cmd)).toBe(false)
  })

  it("does not take /dev/rbd12 for /dev/rbd1", () => {
    const re = new RegExp(/^p="([^"]+)"/.exec(buildEndCopyCmd("/dev/rbd1"))![1])
    expect(re.test("dd if=/dev/nbd0 of=/dev/rbd12 bs=1")).toBe(false)
  })

  it("matches a volume group whose name holds a '+'", () => {
    const re = new RegExp(/^p="([^"]+)"/.exec(buildEndCopyCmd("/dev/vg+a/vm-1-disk-0"))![1])
    expect(re.test("dd if=/dev/nbd0 of=/dev/vg+a/vm-1-disk-0 bs=1")).toBe(true)
  })

  it("refuses a target it cannot name in a pattern", () => {
    expect(() => buildEndCopyCmd("/dev/x$(reboot)")).toThrow("cannot check")
  })

  it.skipIf(spawnSync("pgrep", ["--version"]).status !== 0)("really ends such a process, and says so when there is none", { timeout: 20_000 }, async () => {
    const dev = `/dev/pxc-test/vm-${process.pid}-disk-0`
    expect(spawnSync("sh", ["-c", buildEndCopyCmd(dev)], { encoding: "utf8" }).stdout.trim()).toBe(COPY_STOPPED)
    const child = spawn("sh", ["-c", `sleep 60; : dd if='/dev/nbd0' of='${dev}' bs=1`])
    const ended = new Promise<string | null>(r => child.on("exit", (_c, signal) => r(signal)))
    expect(spawnSync("sh", ["-c", buildEndCopyCmd(dev)], { encoding: "utf8" }).stdout.trim()).toBe(COPY_STOPPED)
    expect(await ended).toBe("SIGTERM")
  })
})

describe("watchCancel", () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it("stops the command once when the migration is cancelled", async () => {
    let cancelled = false
    const stop = vi.fn(async () => {})
    const w = watchCancel({ cancelled: () => cancelled, stop })
    await vi.advanceTimersByTimeAsync(4000)
    expect(stop).not.toHaveBeenCalled()
    cancelled = true
    await vi.advanceTimersByTimeAsync(6000)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(w.fired()).toBe(true)
    w.done()
  })

  it("stops watching once done", async () => {
    let cancelled = false
    const stop = vi.fn(async () => {})
    const w = watchCancel({ cancelled: () => cancelled, stop })
    w.done()
    cancelled = true
    await vi.advanceTimersByTimeAsync(10_000)
    expect(stop).not.toHaveBeenCalled()
    expect(w.fired()).toBe(false)
  })
})
