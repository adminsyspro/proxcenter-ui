import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/ssh/exec", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/ssh/exec")>()),
  executeSSH: vi.fn(),
}))

import { executeSSH } from "@/lib/ssh/exec"
import { freshVolumeReadsAsZero } from "./fresh-volume-zero"

const ssh = vi.mocked(executeSSH)
const ask = (storageType: string) =>
  freshVolumeReadsAsZero({ connectionId: "c1", nodeIp: "10.0.0.1", storageType, devicePath: "/dev/vg/vm-1-disk-0" })

beforeEach(() => ssh.mockReset())

describe("freshVolumeReadsAsZero", () => {
  it.each(["zfspool", "rbd"])("trusts a new %s volume without asking the node", async type => {
    expect(await ask(type)).toBe(true)
    expect(ssh).not.toHaveBeenCalled()
  })

  // A thick volume shows what its blocks held before: every zero must be written.
  it.each(["lvm", "iscsi", "dir", "unknown"])("never trusts %s", async type => {
    expect(await ask(type)).toBe(false)
    expect(ssh).not.toHaveBeenCalled()
  })

  it("trusts LVM-thin when the pool zeroes the chunks it hands out", async () => {
    ssh.mockResolvedValue({ success: true, output: "  zero \n" })
    expect(await ask("lvmthin")).toBe(true)
    expect(ssh.mock.calls[0][2]).toBe("lvs --noheadings -o zero '/dev/vg/vm-1-disk-0' 2>/dev/null")
  })

  it.each([
    ["zeroing is off on the pool", { success: true, output: "  \n" }],
    ["the node does not answer", { success: false, error: "timeout" }],
  ])("does not trust LVM-thin when %s", async (_label, result) => {
    ssh.mockResolvedValue(result)
    expect(await ask("lvmthin")).toBe(false)
  })
})
