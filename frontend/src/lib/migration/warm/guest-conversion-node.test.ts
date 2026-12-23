import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("@/lib/ssh/exec", async (importActual) => ({ ...(await importActual<typeof import("@/lib/ssh/exec")>()), executeSSH: vi.fn() }))
vi.mock("@/lib/connections/getConnection", () => ({ getConnectionById: vi.fn(async () => ({ baseUrl: "https://pve:8006" })) }))
vi.mock("@/lib/db/prisma", () => ({ prisma: {} }))
vi.mock("../pve-tasks", () => ({ getNodeSshEndpointForMigration: vi.fn(async () => "10.0.0.9") }))

import { executeSSH } from "@/lib/ssh/exec"
import { checkGuestConversionNode } from "./guest-conversion-node"

beforeEach(() => { vi.mocked(executeSSH).mockReset() })

describe("checkGuestConversionNode (#1000)", () => {
  it("reads the node with a read-only probe and splits what Linux and Windows guests need", async () => {
    vi.mocked(executeSSH).mockResolvedValue({ success: true, output: "v2v-in-place\nv2v-version=2.6.0\nv2v-probed\n" })
    expect(await checkGuestConversionNode("c1", "pve1")).toEqual({
      linux: [],
      windows: ["the VirtIO drivers for Windows (/usr/share/virtio-win/virtio-win.iso)", "rhsrvany.exe (Windows first-boot helper)"],
      // the dialog warns about a Windows release this virt-v2v does not know (#1173)
      virtV2v: { version: "2.6.0", knows: [] },
    })
    expect(vi.mocked(executeSSH).mock.calls[0][1]).toBe("10.0.0.9")
    expect(vi.mocked(executeSSH).mock.calls[0][4]).toEqual({ op: "migration.warm", readOnly: true })
  })

  it("reports the room the conversion has on the node, for the dialog to hold the launch", async () => {
    vi.mocked(executeSSH).mockResolvedValue({ success: true, output: "v2v-in-place\nv2v-space=/var/tmp,1048576,/\nv2v-space=/tmp,8589934592,/tmp\n" })
    expect((await checkGuestConversionNode("c1", "pve1")).space).toEqual({ ok: false, dir: "/var/tmp", freeBytes: 1048576, requiredBytes: 5368709120 })
  })

  it("reports a probe that could not run instead of throwing", async () => {
    vi.mocked(executeSSH).mockResolvedValue({ success: false, output: "", error: "auth failed" })
    expect(await checkGuestConversionNode("c1", "pve1")).toEqual({ linux: [], windows: [], error: "auth failed" })
    vi.mocked(executeSSH).mockImplementation(async () => { throw new Error("no route") })
    expect((await checkGuestConversionNode("c1", "pve1")).error).toBe("no route")
  })
})
