import { describe, it, expect, vi } from "vitest"
import { DISK_COPY_MIN_TIMEOUT_MS, diskCopyTimeoutMs } from "./disk-copy-timeout"
import {
  stageUnconvertedDisks,
  unconvertedDiskName,
  unconvertedNicModel,
  unconvertedStageCommand,
  unconvertedVmConfig,
} from "./unconverted-import"

const windows = {
  name: "w22", guestOS: "Microsoft Windows Server 2022 (64-bit)", guestId: "windows2019srvNext_64Guest",
  numCPU: 4, numCoresPerSocket: 2, sockets: 2, memoryMB: 8192, firmware: "efi",
} as any
const linux = { ...windows, guestOS: "Rocky Linux (64-bit)", guestId: "rockylinux_64Guest", firmware: "bios", sockets: 0 } as any

describe("unconvertedDiskName", () => {
  it("pads the index so a plain sort keeps the source order past ten disks", () => {
    const names = Array.from({ length: 12 }, (_, i) => unconvertedDiskName(i, "raw"))
    expect([...names].sort()).toEqual(names)
    expect(unconvertedDiskName(0, "qcow2")).toBe("disk-000.qcow2")
    expect(unconvertedDiskName(11, "raw")).toBe("disk-011.raw")
  })
})

describe("unconvertedStageCommand", () => {
  it("writes the VMDK unchanged in the asked format, then removes the download", () => {
    expect(unconvertedStageCommand("/tmp/v2v-j/disk-0.vmdk", "/st/proxcenter-v2v/j", 0, "qcow2")).toBe(
      "qemu-img convert -f vmdk -O qcow2 '/tmp/v2v-j/disk-0.vmdk' '/st/proxcenter-v2v/j/disk-000.qcow2' 2>&1 && rm -f '/tmp/v2v-j/disk-0.vmdk'",
    )
  })

  it("renames a disk already decoded to raw, and names its format when it converts it", () => {
    expect(unconvertedStageCommand("/t/disk-0.nfcraw", "/t", 0, "raw")).toBe("mv '/t/disk-0.nfcraw' '/t/disk-000.raw' 2>&1")
    expect(unconvertedStageCommand("/t/disk-0.nfcraw", "/st", 0, "qcow2")).toBe(
      "qemu-img convert -f raw -O qcow2 '/t/disk-0.nfcraw' '/st/disk-000.qcow2' 2>&1 && rm -f '/t/disk-0.nfcraw'",
    )
  })

  it("quotes paths a shell would otherwise split or expand", () => {
    expect(unconvertedStageCommand("/tmp/a b/$(x).vmdk", "/out", 1, "raw")).toContain("'/tmp/a b/$(x).vmdk' '/out/disk-001.raw'")
  })
})

describe("stageUnconvertedDisks", () => {
  it("stages every disk in order with the long timeout and logs each one", async () => {
    const exec = vi.fn(async (_cmd: string, _timeoutMs?: number) => ({ success: true, output: "" }))
    const log = vi.fn(async (_msg: string, _level?: string) => {})

    await stageUnconvertedDisks({ downloadedDisks: ["/t/disk-0.vmdk", "/t/disk-1.vmdk"], outputDir: "/o", format: "raw", exec, log })

    expect(exec.mock.calls.map(c => c[0])).toEqual([
      "mkdir -p '/o'",
      unconvertedStageCommand("/t/disk-0.vmdk", "/o", 0, "raw"),
      unconvertedStageCommand("/t/disk-1.vmdk", "/o", 1, "raw"),
    ])
    expect(exec.mock.calls[1][1]).toBe(DISK_COPY_MIN_TIMEOUT_MS)
    expect(log).toHaveBeenCalledWith("[Disk 2/2] Disk written", "success")
  })

  it("waits longer for a disk that four hours cannot copy", async () => {
    const exec = vi.fn(async (_cmd: string, _timeoutMs?: number) => ({ success: true }))
    await stageUnconvertedDisks({ downloadedDisks: ["/t/disk-0.nfcraw"], outputDir: "/o", format: "qcow2", largestDiskBytes: 5 * 1024 ** 4, exec, log: async () => {} })
    expect(exec.mock.calls[1][1]).toBe(diskCopyTimeoutMs(5 * 1024 ** 4))
  })

  it("stops on the first failure with qemu-img's own words", async () => {
    const exec = vi.fn(async (cmd: string) => cmd.startsWith("qemu-img") ? { success: false, error: "  boom  " } : { success: true })
    const log = vi.fn(async () => {})

    await expect(stageUnconvertedDisks({ downloadedDisks: ["/t/disk-0.vmdk", "/t/disk-1.vmdk"], outputDir: "/o", format: "qcow2", exec, log }))
      .rejects.toThrow("[Disk 1/2] Could not write the downloaded disk: boom")
    expect(exec).toHaveBeenCalledTimes(2)
  })

  it("names an unknown error when qemu-img says nothing", async () => {
    const exec = vi.fn(async (cmd: string) => ({ success: !cmd.startsWith("qemu-img") }))
    await expect(stageUnconvertedDisks({ downloadedDisks: ["/t/d.vmdk"], outputDir: "/o", format: "raw", exec, log: async () => {} }))
      .rejects.toThrow("Could not write the downloaded disk: unknown error")
  })
})

describe("unconvertedVmConfig", () => {
  it("describes the VM from the vCenter inspection", () => {
    expect(unconvertedVmConfig("w22", windows)).toEqual({
      name: "w22", memory: 8192, cores: 2, sockets: 2, firmware: "efi", ostype: "win10",
      machine: "q35", scsihw: "virtio-scsi-single", nics: [], disks: [],
    })
  })

  it("counts cores per socket, the way Proxmox multiplies them, and falls back to the total", () => {
    expect(unconvertedVmConfig("w22", windows)).toMatchObject({ cores: 2, sockets: 2 })
    expect(unconvertedVmConfig("w22", { ...windows, numCoresPerSocket: 0 })).toMatchObject({ cores: 4 })
  })

  it("defaults a missing socket count to one and keeps a Linux guest on l26 / BIOS", () => {
    expect(unconvertedVmConfig("r9", linux)).toMatchObject({ sockets: 1, firmware: "bios", ostype: "l26" })
  })
})

describe("unconvertedNicModel", () => {
  it("gives Windows the e1000 its in-box driver handles and keeps VirtIO elsewhere", () => {
    expect(unconvertedNicModel(windows)).toBe("e1000")
    expect(unconvertedNicModel(linux)).toBe("virtio")
  })
})
