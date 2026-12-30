import { describe, expect, it } from "vitest"

import { diskFormatOf, isStandaloneQcow2, isStandaloneVmdk, qcow2InfoCommand, vmdkInfoCommand } from "./disk-format"

describe("diskFormatOf", () => {
  it.each([
    ["/mnt/hyperv/vm.vhdx", "vhdx"], ["/mnt/hyperv/VM.VHDX", "vhdx"], ["/mnt/hyperv/vm_1.avhdx", "vhdx"],
    ["/mnt/hyperv/data.vhd", "vpc"], ["/tmp/disk-0.vmdk", "vmdk"], ["/tmp/a.qcow2", "qcow2"],
    ["/tmp/nutanix-x/disk-0.raw", "raw"], ["/tmp/a.img", "raw"], ["/tmp/v2v/vm-sda", "raw"], ["/tmp/a.qcow2/disk", "raw"],
  ])("%s is %s", (path, format) => {
    expect(diskFormatOf(path)).toBe(format)
  })
})

describe("isStandaloneQcow2", () => {
  const info = (extra: object) => JSON.stringify({ format: "qcow2", "virtual-size": 1, ...extra })

  it("accepts an image that names no other file", () => {
    expect(isStandaloneQcow2(info({ "format-specific": { data: { compat: "1.1" } } }))).toBe(true)
  })

  it.each([
    ["a backing file", info({ "backing-filename": "/x" })],
    ["a data file", info({ "format-specific": { data: { "data-file": "/x" } } })],
    ["another format", JSON.stringify({ format: "raw" })],
    ["an error", "qemu-img: Could not open 'x': Image is not in qcow2 format"],
    ["nothing", undefined],
  ])("refuses %s", (_label, output) => {
    expect(isStandaloneQcow2(output)).toBe(false)
  })

  it("names the format it reads the file as", () => {
    expect(qcow2InfoCommand("/tmp/a b")).toBe("qemu-img info -f qcow2 --output=json '/tmp/a b' 2>&1")
  })
})

// The answers are those of qemu-img 10.0.13, shortened.
describe("isStandaloneVmdk", () => {
  const path = "/tmp/m/disk-0.vmdk"
  const info = (over: object = {}, extents: object[] = [{ filename: path, format: "" }]) => JSON.stringify({
    format: "vmdk", filename: path, "format-specific": { type: "vmdk", data: { "create-type": "streamOptimized", extents } }, ...over,
  })

  it("accepts a disk held by its own file", () => {
    expect(isStandaloneVmdk(info(), path)).toBe(true)
  })

  it.each([
    ["a parent", info({ "backing-filename": "/x.vmdk", "full-backing-filename": "/x.vmdk" })],
    ["an extent in another file", info({}, [{ filename: path }, { filename: "/x.raw", format: "FLAT" }])],
    ["no extent", info({}, [])],
    ["another format", JSON.stringify({ format: "raw" })],
    ["an error", "qemu-img: Could not open 'x': invalid VMDK image descriptor"],
    ["nothing", undefined],
  ])("refuses %s", (_label, output) => {
    expect(isStandaloneVmdk(output, path)).toBe(false)
  })

  it("names the format it reads the file as", () => {
    expect(vmdkInfoCommand("/tmp/a b")).toBe("qemu-img info -f vmdk --output=json '/tmp/a b' 2>&1")
  })
})
