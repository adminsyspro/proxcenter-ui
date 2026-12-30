import { describe, it, expect, vi, beforeEach } from "vitest"
import { buildJobReaderSweepCmd, buildNbdConnectCmd, buildReaderTeardownCmd, nbdAttachError, startVddkReader, stopVddkReader, withReaderLog, VDDK_ATTACH_TIMEOUT_MS, VDDK_LAUNCH_TIMEOUT_MS } from "./vddk-reader"
import type { VddkOpts } from "./vddk-cmd"

// Mock only executeSSH; keep the real shellEscape (vddk-cmd uses it transitively).
vi.mock("@/lib/ssh/exec", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/ssh/exec")>()
  return { ...actual, executeSSH: vi.fn() }
})
import { executeSSH } from "@/lib/ssh/exec"
const mockSSH = executeSSH as unknown as ReturnType<typeof vi.fn>

const OPTS: VddkOpts = {
  sock: "/tmp/v.sock", libdir: "/opt/vddk", server: "10.0.0.9", user: "root",
  passwordFile: "/tmp/pw", thumbprint: "AB:CD", moref: "vm-9", diskPath: "[ds] vm/vm.vmdk",
}

describe("pure builders", () => {
  it("attaches the socket to the first FREE nbd device and echoes the choice", () => {
    const c = buildNbdConnectCmd("/tmp/v.sock")
    // Iterate the kernel NBD devices and skip any whose client is live (its pid
    // file is non-empty) — a device left allocated by a previous failed/aborted
    // attempt keeps its pid file, so it is skipped instead of blocking the retry
    // with "nbd0 already in use" (#521).
    expect(c).toContain("for i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15")
    expect(c).toContain("[ -s /sys/block/nbd$i/pid ] && continue")
    // Attach to the candidate device and, on success, report which one we took.
    expect(c).toContain("nbd-client -unix '/tmp/v.sock' /dev/nbd$i")
    expect(c).toContain('echo "NBD_DEV=$ATTACHED"')
    // No fixed per-disk device is hardcoded any more (that was the collision cause).
    expect(c).not.toContain("/dev/nbd3")
    // Never detach inside the allocation loop: on a lost race the candidate is
    // owned by another concurrent migration, and `nbd-client -d` would disconnect
    // its live reader. A failed attach must simply fall through to the next device.
    expect(c).not.toContain("nbd-client -d")
    // Next device only on a lost race; a refusal by nbdkit on a clean device
    // ends the loop instead of costing a retry window per device (roadmap#177).
    expect(c).toContain(`[ -s /sys/block/nbd$i/pid ] || [ "$(cat /sys/block/nbd$i/size 2>/dev/null)" != 0 ] || { REFUSED=1; break; }`)
    expect(c.indexOf("|| { REFUSED=1; break; }")).toBeGreaterThan(c.indexOf("nbd-client -unix"))
    // That refusal is reported as the server's, not as a lack of free devices.
    expect(c).toContain('if [ -n "$REFUSED" ]; then echo "NBD_SERVER_REFUSED: ${err}"; else echo "NBD_ALLOC_FAILED: ${err}"; fi; exit 1')
  })
  it("tears down device, nbdkit, socket, password file", () => {
    const c = buildReaderTeardownCmd({ nbdDev: "/dev/nbd3", sock: "/tmp/v.sock", pwFile: "/tmp/pw" })
    expect(c).toContain("nbd_release_tree() {")
    expect(c).toContain("nbd_release_holders() {")
    expect(c).toContain("nbd_release_holders /dev/nbd3")
    expect(c).toContain("nbd-client -d /dev/nbd3")
    expect(c.indexOf("nbd_release_tree() {")).toBeLessThan(c.indexOf("nbd_release_holders /dev/nbd3"))
    expect(c.indexOf("nbd_release_holders() {")).toBeLessThan(c.indexOf("nbd_release_holders /dev/nbd3"))
    expect(c.indexOf("nbd_release_holders /dev/nbd3")).toBeLessThan(c.indexOf("nbd-client -d /dev/nbd3"))
    expect(c).toContain("/tmp/v.sock")
    expect(c).toContain("/tmp/pw")
    // Guard against the pkill self-match: the pattern must be "[n]bdkit", not
    // "nbdkit", otherwise pkill -f matches this teardown command's own shell
    // (its argv carries the pattern) and SIGTERMs it (exit 143, rm cleanup unrun).
    expect(c).toContain("pkill -f '[n]bdkit.*/tmp/v.sock'")
  })
  it("also removes the log file when present in the handle", () => {
    const c = buildReaderTeardownCmd({ nbdDev: "/dev/nbd3", sock: "/tmp/v.sock", pwFile: "/tmp/pw", logFile: "/tmp/v.log" })
    expect(c).toContain("/tmp/v.log")
    const lastLine = c.split("\n").at(-1)
    expect(lastLine).toMatch(/rm -f '\/tmp\/v\.sock' '\/tmp\/v\.sock\.rate' '\/tmp\/pw' '\/tmp\/v\.log'$/)
    expect(lastLine).toContain("pkill -f '[n]bdkit.*/tmp/v.sock'")
  })
  it("omits the device detach when no device was allocated (attach failed before a device was chosen)", () => {
    const c = buildReaderTeardownCmd({ nbdDev: "", sock: "/tmp/v.sock", pwFile: "/tmp/pw" })
    // With no owned device there is nothing to detach; a bare `nbd-client -d`
    // would error and, worse, could target an unintended device.
    expect(c).not.toContain("nbd-client -d")
    expect(c).not.toContain("nbd_release_holders")
    // nbdkit and temp files are still cleaned up.
    expect(c).toContain("pkill -f '[n]bdkit.*/tmp/v.sock'")
    expect(c).toContain("rm -f '/tmp/v.sock' '/tmp/v.sock.rate' '/tmp/pw'")
  })
  it("quotes a socket path holding shell characters and detaches only a real /dev/nbdN", () => {
    const sock = "/tmp/v $(touch /tmp/pwned) `id`.sock"
    const c = buildReaderTeardownCmd({ nbdDev: "/dev/nbd3; reboot", sock, pwFile: "/tmp/pw" })
    // The device name came from remote output: anything but /dev/nbdN is not detached.
    expect(c).not.toContain("nbd-client -d")
    expect(c).not.toContain("reboot")
    expect(c).toContain(`pkill -f '[n]bdkit.*${sock}'`)
    expect(c).toContain(`rm -f '${sock}' '${sock}.rate' '/tmp/pw'`)
    expect(buildNbdConnectCmd(sock)).toContain(`nbd-client -unix '${sock}' /dev/nbd$i`)
  })
})

describe("startVddkReader", () => {
  beforeEach(() => mockSSH.mockReset())

  it("writes the password file, launches nbdkit, waits for the socket, attaches a free device", async () => {
    // call 0: pw-write + launch ; call 1: socket missing ; call 2: socket EXISTS ; call 3: nbd-client attach (reports the chosen device)
    mockSSH
      .mockResolvedValueOnce({ success: true, output: "12345" })
      .mockResolvedValueOnce({ success: true, output: "" })
      .mockResolvedValueOnce({ success: true, output: "EXISTS" })
      .mockResolvedValueOnce({ success: true, output: "NBD_DEV=/dev/nbd0" })

    const handle = await startVddkReader("conn", "10.99.99.201", OPTS, "s3cr3t", { intervalMs: 0, maxAttempts: 5 })

    // The device is whatever the node reported free, not a caller-chosen index.
    expect(handle.nbdDev).toBe("/dev/nbd0")
    expect(handle.sock).toBe("/tmp/v.sock")
    expect(handle.pwFile).toBe("/tmp/pw")
    // The launch call writes the password (no trailing newline) and backgrounds nbdkit to a log file.
    const launchCmd = mockSSH.mock.calls[0][2] as string
    expect(launchCmd).toContain("printf '%s'")
    expect(launchCmd).toContain("nohup nbdkit -f -r -U '/tmp/v.sock' --filter=rate --filter=retry vddk")
    // A rate file left by an earlier reader on the same socket must not cap this one.
    expect(launchCmd).toContain("rm -f '/tmp/v.sock' '/tmp/v.sock.rate';")
    expect(launchCmd).not.toContain("\ns3cr3t\n") // password not heredoc'd raw
    // The device-attach call uses the free-device connect builder.
    const connectCmd = mockSSH.mock.calls[3][2] as string
    expect(connectCmd).toContain("nbd-client -unix '/tmp/v.sock' /dev/nbd$i")
    // The attach waits for nbdkit's open, which the retry filter may repeat for
    // about a minute (roadmap#177): it needs more than the 30 s default.
    expect(mockSSH.mock.calls[3][3]).toBe(VDDK_ATTACH_TIMEOUT_MS)
    expect(VDDK_ATTACH_TIMEOUT_MS).toBeGreaterThan((2 + 4 + 8 + 16 + 32) * 1000)
  })

  it("returns the actual device the node picked (not a fixed index)", async () => {
    mockSSH.mockImplementation(async (...args: unknown[]) => {
      const cmd = String(args[2] ?? "")
      if (cmd.includes("test -S")) return { success: true, output: "EXISTS" }
      if (cmd.includes("nbd-client -unix")) return { success: true, output: "NBD_DEV=/dev/nbd7" }
      return { success: true, output: "12345" }
    })
    const handle = await startVddkReader("conn", "10.99.99.201", OPTS, "pw", { intervalMs: 0, maxAttempts: 3 })
    expect(handle.nbdDev).toBe("/dev/nbd7")
  })

  it("throws with the nbdkit log when the socket never appears", async () => {
    // socket never EXISTS; on timeout the log fetch surfaces the real VDDK error
    mockSSH.mockImplementation(async (...args: unknown[]) => {
      const cmd = String(args[2] ?? "")
      if (cmd.includes("test -S")) return { success: true, output: "" }
      if (cmd.includes("cat ")) return { success: true, output: "nbdkit: vddk: Login failed: bad thumbprint" }
      return { success: true, output: "12345" }
    })

    await expect(
      startVddkReader("conn", "10.99.99.201", OPTS, "pw", { intervalMs: 0, maxAttempts: 3 }),
    ).rejects.toThrow(/bad thumbprint|nbdkit/i)
  })

  it("gives the launch its own budget and cleans up when it times out (#1028)", async () => {
    // The node answered the launch in 37 s once: past the 30 s default, yet it
    // went on to start nbdkit and leave the password file behind.
    mockSSH.mockImplementation(async (...args: unknown[]) => {
      const cmd = String(args[2] ?? "")
      if (cmd.includes("umask 077")) return { success: false, error: "orchestrator SSH timeout (120s)" }
      return { success: true, output: "" }
    })
    await expect(
      startVddkReader("conn", "10.99.99.201", OPTS, "pw", { intervalMs: 0, maxAttempts: 3 }),
    ).rejects.toThrow("failed to launch nbdkit-vddk: orchestrator SSH timeout (120s)")
    expect(mockSSH.mock.calls[0][3]).toBe(VDDK_LAUNCH_TIMEOUT_MS)
    const teardown = String(mockSSH.mock.calls[1][2])
    expect(teardown).toContain("pkill -f '[n]bdkit.*/tmp/v.sock'")
    expect(teardown).toContain("rm -f '/tmp/v.sock' '/tmp/v.sock.rate' '/tmp/pw' '/tmp/v.sock.log'")
    // no device was attached, so none is detached
    expect(teardown).not.toContain("nbd-client -d")
    expect(mockSSH).toHaveBeenCalledTimes(2)
  })

  it("gives up the attach at once when the migration is cancelled", async () => {
    vi.useFakeTimers()
    try {
      let cancelled = false
      let refuse: (v: unknown) => void = () => {}
      mockSSH.mockReset()
        .mockResolvedValueOnce({ success: true, output: "1" })
        .mockResolvedValueOnce({ success: true, output: "EXISTS" })
        .mockImplementationOnce(() => new Promise(r => { refuse = r }))
        .mockImplementation(async (_c: string, _ip: string, cmd?: string) => { if (cmd?.includes("pkill")) refuse({ success: false, output: "" }); return { success: true, output: "" } })
      const run = startVddkReader("c", "10.0.0.1", {
        sock: "/tmp/proxcenter-vddk-j-1.sock", libdir: "/l", server: "s", user: "u", passwordFile: "/tmp/proxcenter-vddk-j-1.pw", thumbprint: "AA", moref: "1", diskPath: "[d] a.vmdk",
      }, "pw", { intervalMs: 0, cancelled: () => cancelled }).then(() => null, (e: Error) => e)
      await vi.advanceTimersByTimeAsync(10_000)
      cancelled = true
      await vi.advanceTimersByTimeAsync(3_000)
      expect((await run)?.message).toBe("Migration cancelled")
    } finally { vi.useRealTimers() }
  })

  it("throws when no free device could be attached", async () => {
    // Every candidate was busy (or lost to a race): the command exits non-zero
    // with NBD_ALLOC_FAILED and no NBD_DEV line, so no device is returned.
    mockSSH.mockImplementation(async (...args: unknown[]) => {
      const cmd = String(args[2] ?? "")
      if (cmd.includes("test -S")) return { success: true, output: "EXISTS" }
      if (cmd.includes("nbd-client -unix")) return { success: false, output: "NBD_ALLOC_FAILED: nbd0 already in use", error: "" }
      return { success: true, output: "" }
    })
    await expect(
      startVddkReader("conn", "10.99.99.201", OPTS, "pw", { intervalMs: 0, maxAttempts: 3 }),
    ).rejects.toThrow(/free NBD device|already in use/i)
  })

  it("reports nbdkit's refusal of the disk from its log, not a device shortage", async () => {
    const line = "nbdkit: vddk[1]: error: OpenVDDK: VixDiskLib: VixDiskLib_Open: disk chain incomplete: a file is missing: [ds] a+b/a+b.vmdk"
    mockSSH.mockImplementation(async (...args: unknown[]) => {
      const cmd = String(args[2] ?? "")
      if (cmd.includes("test -S")) return { success: true, output: "EXISTS" }
      if (cmd.includes("nbd-client -unix")) return { success: false, output: "NBD_SERVER_REFUSED: Exiting.", error: "" }
      if (cmd.startsWith("cat ")) return { success: true, output: `${line}\n${line}\n${line}\n` }
      return { success: true, output: "" }
    })
    await expect(
      startVddkReader("conn", "10.99.99.201", OPTS, "pw", { intervalMs: 0, maxAttempts: 3 }),
    ).rejects.toThrow(new Error(`nbdkit could not open the source disk: ${line}`))
    // The log is read before teardown removes it; no device was owned.
    const teardown = mockSSH.mock.calls.map(c => String(c[2])).find(c => c.includes("pkill -f"))
    expect(teardown).not.toContain("nbd-client -d")
  })
})

describe("nbdAttachError", () => {
  // The nbdkit log of discussion #1353: the retry filter repeated the same
  // refused open, so each line came several times.
  const refusedLog = [
    "nbdkit: vddk[1]: error: OpenVDDK: VixDiskLib: VixDiskLib_OpenEx: transport nbdssl: disk chain incomplete: a file is missing: [ds] a+b/a+b.vmdk",
    "nbdkit: vddk[1]: error: VixDiskLib_Open: [ds] a+b/a+b.vmdk: Unspecified failure",
    "nbdkit: vddk[1]: debug: retry 1: waiting 2 seconds before retrying",
  ]
  const log = [...refusedLog, ...refusedLog, ...refusedLog].join("\n")

  it("names nbdkit's refusal and gives each distinct error line once", () => {
    const m = nbdAttachError("Negotiation: ..Error: Unknown error returned by server.\nNBD_SERVER_REFUSED: Exiting.", log)
    expect(m).toBe(`nbdkit could not open the source disk: ${refusedLog[0]}\n${refusedLog[1]}`)
    expect(m).not.toContain("free NBD device")
    expect(m).not.toContain("Negotiation")
  })
  it("falls back to the whole log, or (empty), when it holds no error line", () => {
    expect(nbdAttachError("NBD_SERVER_REFUSED: x", "  nbdkit: starting\n")).toBe("nbdkit could not open the source disk: nbdkit: starting")
    expect(nbdAttachError("NBD_SERVER_REFUSED: x", "")).toBe("nbdkit could not open the source disk: (empty)")
  })
  it("keeps the device message when no free device could be attached", () => {
    expect(nbdAttachError(" NBD_ALLOC_FAILED: nbd0 already in use \n", "")).toBe(
      "nbd-client failed to attach a free NBD device: NBD_ALLOC_FAILED: nbd0 already in use | nbdkit log: (empty)",
    )
  })
})

describe("stopVddkReader", () => {
  beforeEach(() => mockSSH.mockReset())
  it("issues the teardown command", async () => {
    mockSSH.mockResolvedValue({ success: true, output: "" })
    await stopVddkReader("conn", "10.99.99.201", { nbdDev: "/dev/nbd3", sock: "/tmp/v.sock", pwFile: "/tmp/pw", logFile: "/tmp/v.log" })
    const cmd = mockSSH.mock.calls[0][2] as string
    expect(cmd).toContain("nbd_release_holders /dev/nbd3")
    expect(cmd).toContain("nbd-client -d /dev/nbd3")
    expect(cmd).toContain("pkill -f")
  })
})

describe("buildJobReaderSweepCmd", () => {
  it("stops every reader of the job and removes its files", () => {
    expect(buildJobReaderSweepCmd("cmul0xk1b03tr01p5nb6ps2gw")).toBe(
      'pkill -f "[n]bdkit.*/tmp/proxcenter-vddk-cmul0xk1b03tr01p5nb6ps2gw-" 2>/dev/null; rm -f /tmp/proxcenter-vddk-cmul0xk1b03tr01p5nb6ps2gw-*',
    )
  })

  it("sweeps nothing for an id that could widen the glob or the pattern", () => {
    expect(buildJobReaderSweepCmd("")).toBeNull()
    expect(buildJobReaderSweepCmd("a*")).toBeNull()
    expect(buildJobReaderSweepCmd("a b")).toBeNull()
    expect(buildJobReaderSweepCmd("a/../b")).toBeNull()
  })
})

describe("withReaderLog", () => {
  const handle = { nbdDev: "/dev/nbd0", sock: "/tmp/v.sock", pwFile: "/tmp/pw", logFile: "/tmp/v.sock.log" }
  beforeEach(() => mockSSH.mockReset())

  it("adds each distinct nbdkit error line to a failed copy, read before the teardown removes the log", async () => {
    const line = "nbdkit: vddk[1]: error: VixDiskLib_Read: Unknown error"
    mockSSH.mockResolvedValue({ success: true, output: `${line}\nnbdkit: debug: retry\n${line}\n` })
    const cause = new Error("block apply failed on disk 2: dd: error reading '/dev/nbd0': Input/output error")
    const e = await withReaderLog("conn", "10.99.99.201", handle, cause) as Error
    expect(e.message).toBe(`${cause.message} | nbdkit log: ${line}`)
    expect(e.cause).toBe(cause)
    expect(mockSSH.mock.calls[0][2]).toBe("tail -n 40 '/tmp/v.sock.log' 2>/dev/null")
  })

  it("returns the error as it is when the log holds no error line or could not be read", async () => {
    const cause = new Error("block apply failed on disk 1: SSH connection timeout (43200s)")
    mockSSH.mockResolvedValue({ success: true, output: "nbdkit: debug: starting\n" })
    expect(await withReaderLog("conn", "10.99.99.201", handle, cause)).toBe(cause)
    mockSSH.mockResolvedValue({ success: false, error: "Exit code 1" })
    expect(await withReaderLog("conn", "10.99.99.201", handle, cause)).toBe(cause)
  })

  it("reads nothing for a cancellation, a reader without a log, or a non-Error", async () => {
    const cancelled = new Error("Migration cancelled")
    expect(await withReaderLog("conn", "10.99.99.201", handle, cancelled)).toBe(cancelled)
    const failed = new Error("x")
    expect(await withReaderLog("conn", "10.99.99.201", { ...handle, logFile: undefined }, failed)).toBe(failed)
    expect(await withReaderLog("conn", "10.99.99.201", handle, "boom")).toBe("boom")
    expect(mockSSH).not.toHaveBeenCalled()
  })
})
