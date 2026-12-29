import { execFileSync } from "node:child_process"

import { describe, expect, it, vi } from "vitest"

import { checkSystemDriveSpace, guestSpaceProbeScript, lowGuestSpaceCause, parseGuestSpaceProbe } from "./guest-space"

/** virt-v2v 2.6.0's log on a Windows with a full C: (discussion 1657, reproduced on the lab on 29/12). */
const FULL_DRIVE_LOG = `[  40.8] Checking for sufficient free disk space in the guest
{ "message": "not enough free space for conversion on filesystem ‘/’.  20.1 MB free < 100 MB needed", "timestamp": "2026-12-29T12:04:46.531766943+02:00", "type": "error" }
virt-v2v: error: not enough free space for conversion on filesystem ‘/’.  20.1 MB free < 100 MB needed
`

const MiB = 1048576
/** The probe's report for a guest whose / has `free` bytes left. */
const report = (type: string, free: number, mounts = ["/dev/sda1: /"]) =>
  [`type ${type}`, ...mounts.map(m => `mount ${m}`), "vfs bsize: 4096", "vfs blocks: 6553087", `vfs bfree: ${Math.floor(free / 4096)}`, "vfs bavail: 1", "end"].join("\n")

describe("lowGuestSpaceCause", () => {
  it("says the full drive is inside the VM, with virt-v2v's figures", () => {
    expect(lowGuestSpaceCause(FULL_DRIVE_LOG)).toBe(
      "the system drive inside the source VM (C: on Windows, / on Linux) is nearly full: 20.1 MB free, and the conversion needs at least 100 MB there",
    )
  })

  it("names another filesystem of the guest", () => {
    expect(lowGuestSpaceCause("virt-v2v: error: not enough free space for conversion on filesystem '/var'.  2.0 MB free < 10 MB needed"))
      .toBe("the filesystem /var inside the source VM is nearly full: 2.0 MB free, and the conversion needs at least 10 MB there")
  })

  it("leaves a full disk on the node, and any other failure, alone", () => {
    expect(lowGuestSpaceCause("virt-v2v: error: write: No space left on device")).toBeNull()
    expect(lowGuestSpaceCause("")).toBeNull()
  })
})

describe("guestSpaceProbeScript", () => {
  it("opens the disk read-only, quoted, in the format of its name", () => {
    expect(guestSpaceProbeScript("/mnt/a b/disk-0.vmdk")).toContain("guestfish --listen --ro --format=vmdk -a '/mnt/a b/disk-0.vmdk' -i")
    expect(guestSpaceProbeScript("/t/disk-0.nfcraw")).toContain("--format=raw -a '/t/disk-0.nfcraw'")
  })

  it("is valid bash", () => {
    expect(() => execFileSync("bash", ["-n", "-c", guestSpaceProbeScript("/t/it's.vmdk")])).not.toThrow()
  })
})

describe("parseGuestSpaceProbe", () => {
  it("reads the free space of / and what virt-v2v asks for on it", () => {
    expect(parseGuestSpaceProbe(report("windows", 20 * MiB))).toEqual({ freeMb: 20, neededMb: 100 })
    expect(parseGuestSpaceProbe(report("linux", 60 * MiB))).toEqual({ freeMb: 60, neededMb: 50 })
    expect(parseGuestSpaceProbe(report("linux", 60 * MiB, ["/dev/sda2: /", "/dev/sda1: /boot"]))).toEqual({ freeMb: 60, neededMb: 100 })
  })

  it("gives no verdict on a disk without a system, a report cut short or figures it cannot read", () => {
    expect(parseGuestSpaceProbe("none")).toBeNull()
    expect(parseGuestSpaceProbe(report("windows", 20 * MiB).replace("\nend", ""))).toBeNull()
    expect(parseGuestSpaceProbe("type windows\nmount /dev/sda1: /\nvfs libguestfs: error: statvfs\nend")).toBeNull()
  })
})

describe("checkSystemDriveSpace", () => {
  const node = (answer: string) => vi.fn(async (cmd: string) => {
    if (cmd.startsWith("cat ") && cmd.includes("space-probe.done")) return { success: true, output: "done" }
    if (cmd.startsWith("cat ") && cmd.includes("space-probe.txt")) return { success: true, output: answer }
    return { success: true, output: "" }
  })

  it("reports a drive the conversion would refuse", async () => {
    const ssh = node(report("windows", 20 * MiB))
    expect(await checkSystemDriveSpace(ssh, "/t", "/t/disk-0.vmdk", { pollMs: 1 })).toEqual({
      ok: false,
      cause: "the system drive inside the source VM (C: on Windows, / on Linux) is nearly full: 20.0 MB free, and the conversion needs at least 100 MB there",
    })
    expect(ssh.mock.calls.at(-1)?.[0]).toBe("rm -f '/t/space-probe.txt' '/t/space-probe.done'")
  })

  it("accepts a drive with room, and says how much", async () => {
    expect(await checkSystemDriveSpace(node(report("windows", 17 * 1024 * MiB)), "/t", "/t/disk-0.vmdk", { pollMs: 1 })).toEqual({ ok: true, freeMb: 17408 })
    expect(await checkSystemDriveSpace(node(report("windows", 100 * MiB)), "/t", "/t/disk-0.vmdk", { pollMs: 1 })).toEqual({ ok: true, freeMb: 100 })
  })

  it("gives no verdict when the probe could not tell", async () => {
    expect(await checkSystemDriveSpace(node("none"), "/t", "/t/disk-0.vmdk", { pollMs: 1 })).toBeNull()
    expect(await checkSystemDriveSpace(vi.fn(async () => { throw new Error("ssh down") }), "/t", "/t/disk-0.vmdk", { pollMs: 1 })).toBeNull()
  })
})
