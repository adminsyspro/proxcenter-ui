import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { buildVmdkDescriptor, isDatastoreDiskPath, isDatastoreName, parseVmdkDescriptor, stageVmdkDescriptors } from "./vmdk-descriptor"

const base = (extent = 'RW 2048 VMFS "web 01-flat.vmdk"', extra = "") => `# Disk DescriptorFile
version=1
encoding="UTF-8"
CID=fffffffe
parentCID=ffffffff
createType="vmfs"
${extra}
# Extent description
${extent}

# The Disk Data Base
#DDB
ddb.adapterType = "lsilogic"
`
const snapshot = (parent = "web-01.vmdk") => `# Disk DescriptorFile
version=1
CID=11111111
parentCID=fffffffe
createType="seSparse"
parentFileNameHint="${parent}"
# Extent description
RW 2048 SESPARSE "web-01-000001-sesparse.vmdk"
`

describe("isDatastoreName", () => {
  it.each(["datastore1", "SAN (1) - prod", "ds.é", "..ds"])("accepts %s", n => expect(isDatastoreName(n)).toBe(true))
  it.each(["", ".", "..", "a/b", "a\nb", "a\r", "a\u0000", "\u007f"])("refuses %j", n => expect(isDatastoreName(n)).toBe(false))
})

describe("isDatastoreDiskPath", () => {
  it.each(["web-01/web-01.vmdk", "web..01/a b,c.vmdk", "root.vmdk"])("accepts %s", p => expect(isDatastoreDiskPath(p)).toBe(true))
  it.each(["../x.vmdk", "a/../../x.vmdk", "/etc/x.vmdk", "a//x.vmdk", "a/./x.vmdk", "a/x", "", "a/x\n.vmdk"])("refuses %j", p => expect(isDatastoreDiskPath(p)).toBe(false))
})

describe("parseVmdkDescriptor", () => {
  it("reads a base disk", () => {
    expect(parseVmdkDescriptor(base())).toEqual({
      createType: "vmfs", cid: "fffffffe", parentCid: "ffffffff", parent: null, extents: [{ sectors: "2048", type: "VMFS", file: "web 01-flat.vmdk" }],
    })
  })

  it.each([
    ["an absolute path", 'RW 2048 FLAT "/etc/hostname" 0'],
    ["a parent folder", 'RW 2048 VMFS "../other/x-flat.vmdk"'],
    ["the parent folder itself", 'RW 2048 VMFS ".."'],
    ["a URI", 'RW 2048 VMFS "vsan://52d5"'],
    ["a container that holds its own descriptor", 'RW 2048 SPARSE "x.vmdk"'],
    ["a snapshot file QEMU may take for another descriptor", 'RW 2048 VMFSSPARSE "x-delta.vmdk"'],
    ["a raw device", 'RW 2048 VMFSRDM "x-rdm.vmdk"'],
    ["an extent QEMU would skip", 'RDONLY 2048 VMFS "x-flat.vmdk"'],
    ["no extent", ""],
  ])("refuses %s", (_label, extent) => {
    expect(() => parseVmdkDescriptor(base(extent))).toThrow()
  })

  it("says what to do about the snapshot format it refuses", () => {
    expect(() => parseVmdkDescriptor(base('RW 2048 VMFSSPARSE "x-delta.vmdk"'))).toThrow(/snapshot.*consolidate/i)
  })

  it("refuses a parent in another folder, a snapshot without one, and a binary file", () => {
    expect(() => parseVmdkDescriptor(snapshot("/etc/passwd"))).toThrow(/outside the folder/)
    expect(() => parseVmdkDescriptor(snapshot("json:{}/x"))).toThrow(/outside the folder/)
    expect(() => parseVmdkDescriptor(snapshot(""))).toThrow(/outside the folder/)
    expect(() => parseVmdkDescriptor("KDMV\u0001\u0000")).toThrow(/not a text descriptor/)
  })
})

describe("stageVmdkDescriptors", () => {
  const stage = async (files: Record<string, string>, name: string) => {
    const reads: string[] = []
    const written: Record<string, string> = {}
    const path = await stageVmdkDescriptors({
      folder: "/mnt/ds/web-01", name, localPrefix: "/mnt/ds.desc/disk0",
      read: async p => { reads.push(p); return files[p.slice("/mnt/ds/web-01/".length)] },
      write: async (p, c) => { written[p] = c },
    })

    return { path, reads, written }
  }

  it("rewrites a snapshot and its base, each read once", async () => {
    const r = await stage({ "web-01-000001.vmdk": snapshot(), "web-01.vmdk": base() }, "web-01-000001.vmdk")
    expect(r.path).toBe("/mnt/ds.desc/disk0-0.vmdk")
    expect(r.reads).toEqual(["/mnt/ds/web-01/web-01-000001.vmdk", "/mnt/ds/web-01/web-01.vmdk"])
    expect(r.written["/mnt/ds.desc/disk0-0.vmdk"]).toContain('parentFileNameHint="/mnt/ds.desc/disk0-1.vmdk"')
    expect(r.written["/mnt/ds.desc/disk0-0.vmdk"]).toContain('RW 2048 SESPARSE "/mnt/ds/web-01/web-01-000001-sesparse.vmdk"')
    expect(r.written["/mnt/ds.desc/disk0-1.vmdk"]).toContain('RW 2048 VMFS "/mnt/ds/web-01/web 01-flat.vmdk"')
    expect(r.written["/mnt/ds.desc/disk0-1.vmdk"]).not.toContain("parentFileNameHint")
  })

  it("writes nothing when one of them is refused, or when they loop", async () => {
    await expect(stage({ "a.vmdk": snapshot("web-01.vmdk"), "web-01.vmdk": base('RW 1 FLAT "/dev/sda" 0') }, "a.vmdk")).rejects.toThrow(/outside the folder/)
    await expect(stage({ "a.vmdk": snapshot("a.vmdk") }, "a.vmdk")).rejects.toThrow(/chain/)
  })
})

const hasQemuImg = (() => { try { execFileSync("qemu-img", ["--version"]); return true } catch { return false } })()

describe.skipIf(!hasQemuImg)("the descriptor written, read by qemu-img", () => {
  it("opens the data file of the VM folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "vmdk-"))
    try {
      writeFileSync(join(dir, "web 01-flat.vmdk"), Buffer.alloc(2048 * 512))
      writeFileSync(join(dir, "local.vmdk"), buildVmdkDescriptor(parseVmdkDescriptor(base()), dir, null))
      expect(JSON.parse(execFileSync("qemu-img", ["info", "-f", "vmdk", "--output=json", join(dir, "local.vmdk")], { encoding: "utf8" }))["virtual-size"]).toBe(2048 * 512)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
