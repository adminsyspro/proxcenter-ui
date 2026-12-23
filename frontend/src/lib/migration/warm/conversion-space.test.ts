import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/ssh/exec", async (importActual) => ({ ...(await importActual<typeof import("@/lib/ssh/exec")>()), executeSSH: vi.fn() }))

import { executeSSH } from "@/lib/ssh/exec"
import {
  conversionSpaceCommand, conversionSpaceOf, describeSpaceShortage, fullNodeDirectory, probeConversionSpace,
  CONVERSION_OVERLAY_BYTES, NODE_TMP_MIN_BYTES, VIRT_V2V_HOST_BYTES,
} from "./conversion-space"

const GiB = 1024 ** 3
const MiB = 1024 ** 2
const out = (varTmp: number, tmp: number, tmpMount = "/tmp") => `virtio-win\nv2v-space=/var/tmp,${varTmp},/\nv2v-space=/tmp,${tmp},${tmpMount}\nv2v-version=2.6.0\n`

describe("where a guest conversion works on the node", () => {
  it("prefers /var/tmp, on disk, when it holds virt-v2v's own files and the overlays", () => {
    expect(conversionSpaceOf(out(8 * GiB, 12 * GiB))).toEqual({ ok: true, dir: "/var/tmp", freeBytes: 8 * GiB, requiredBytes: VIRT_V2V_HOST_BYTES + CONVERSION_OVERLAY_BYTES })
  })

  it("falls back to /tmp when only that one has room for the overlays", () => {
    expect(conversionSpaceOf(out(2.5 * GiB, 12 * GiB))).toMatchObject({ ok: true, dir: "/tmp", freeBytes: 12 * GiB })
  })

  it("does not count the same filesystem twice when /tmp is not apart", () => {
    expect(conversionSpaceOf(out(1.5 * GiB, 1.5 * GiB, "/"))).toMatchObject({ ok: false, dir: "/var/tmp", freeBytes: 1.5 * GiB })
  })

  it("refuses a node whose /var/tmp cannot even hold virt-v2v's own files, whatever /tmp has", () => {
    expect(conversionSpaceOf(out(500 * MiB, 12 * GiB))).toMatchObject({ ok: false, dir: "/var/tmp", freeBytes: 500 * MiB, requiredBytes: 5 * GiB })
  })

  it("refuses a full /tmp even with a large /var/tmp: libguestfs keeps its sockets there", () => {
    expect(conversionSpaceOf(out(80 * GiB, 0))).toEqual({ ok: false, dir: "/tmp", freeBytes: 0, requiredBytes: NODE_TMP_MIN_BYTES })
  })

  it("asks less when the overlays live on a storage of their own (migration test)", () => {
    expect(conversionSpaceOf(out(2.25 * GiB, 1 * GiB), { overlays: false })).toMatchObject({ ok: true, dir: "/var/tmp", requiredBytes: VIRT_V2V_HOST_BYTES })
  })

  it("says nothing when the node did not answer for both directories", () => {
    expect(conversionSpaceOf("virtio-win\n")).toBeUndefined()
    expect(conversionSpaceOf(`v2v-space=/var/tmp,${GiB},/\n`)).toBeUndefined()
    expect(conversionSpaceOf("v2v-space=/var/tmp,x,/\nv2v-space=/tmp,1,/tmp\n")).toBeUndefined()
  })

  it("names the directory, what it has and what is needed", () => {
    expect(describeSpaceShortage({ ok: false, dir: "/var/tmp", freeBytes: 812 * MiB, requiredBytes: 2 * GiB }))
      .toBe("/var/tmp on the target node has 812 MB free and the guest conversion needs 2.0 GB")
  })
})

describe("a directory that filled up during the conversion", () => {
  it("is named with what is left", () => {
    expect(fullNodeDirectory(out(8 * GiB, 0))).toBe("/tmp on the target node is full (0 MB free)")
    expect(fullNodeDirectory(out(3 * MiB, 4 * GiB))).toBe("/var/tmp on the target node is full (3 MB free)")
  })

  it("is not made up when both have room: the guest's own disk may be the full one", () => {
    expect(fullNodeDirectory(out(8 * GiB, 4 * GiB))).toBeNull()
    expect(fullNodeDirectory("")).toBeNull()
  })
})

describe("probeConversionSpace", () => {
  const ssh = vi.mocked(executeSSH)

  beforeEach(() => ssh.mockReset())

  it("reads both directories in one command that only reads", async () => {
    ssh.mockResolvedValue({ success: true, output: out(8 * GiB, 4 * GiB) } as any)
    expect(await probeConversionSpace("c1", "10.0.0.1")).toMatchObject({ ok: true })
    expect(ssh).toHaveBeenCalledTimes(1)
    expect(ssh.mock.calls[0][2]).toBe(conversionSpaceCommand())
    expect(ssh.mock.calls[0][4]).toMatchObject({ op: "migration.warm" })
  })

  it("never turns an unreachable node into a shortage", async () => {
    ssh.mockRejectedValue(new Error("timeout"))
    expect(await probeConversionSpace("c1", "10.0.0.1")).toBeUndefined()
    ssh.mockResolvedValue({ success: false, error: "x" } as any)
    expect(await probeConversionSpace("c1", "10.0.0.1")).toBeUndefined()
  })
})
