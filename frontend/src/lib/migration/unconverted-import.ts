/**
 * Offline migration from vCenter with the guest conversion switched off (#1575).
 *
 * virt-v2v mounts the guest file systems read-write to install the VirtIO
 * drivers, and refuses a Windows volume that was not cleanly unmounted (Fast
 * Startup, hibernation, a hard power-off). Some guests must not be modified at
 * all either (legal hold). With the conversion off the NFC-downloaded VMDKs are
 * written as they are into the images the import phase expects, and the VM is
 * given hardware the untouched guest can boot from: a Windows boot disk on
 * SATA and e1000 NICs, the in-box drivers of every Windows release.
 */

import { shellEscape } from "@/lib/ssh/exec"
import type { EsxiVmConfig } from "@/lib/vmware/soap"
import type { V2vVmConfig } from "./v2vConfigMapper"
import { isWindowsVm } from "./configMapper"
import { diskCopyTimeoutMs } from "./disk-copy-timeout"
import { diskFormatOf } from "./disk-format"

/**
 * Name of the staged image of source disk `index`. Zero-padded so the import
 * phase, which lists the directory with `sort`, sees the disks in source
 * order past the tenth one (disk-10 would sort before disk-2).
 */
export function unconvertedDiskName(index: number, format: "qcow2" | "raw"): string {
  return `disk-${String(index).padStart(3, "0")}.${format}`
}

/**
 * One NFC download (a stream-optimized VMDK, or a disk decoded to raw) into `outputDir`, in the format
 * the import phase adopts or copies, then the download is removed: it is never
 * needed again and holds as much room as the data it carries. A raw disk asked
 * as raw is only renamed: raw is staged in the directory of the downloads.
 */
export function unconvertedStageCommand(vmdkPath: string, outputDir: string, index: number, format: "qcow2" | "raw"): string {
  const target = `${outputDir}/${unconvertedDiskName(index, format)}`
  const sourceFormat = diskFormatOf(vmdkPath)
  if (sourceFormat === "raw" && format === "raw") return `mv ${shellEscape(vmdkPath)} ${shellEscape(target)} 2>&1`

  return `qemu-img convert -f ${sourceFormat} -O ${format} ${shellEscape(vmdkPath)} ${shellEscape(target)} 2>&1 && rm -f ${shellEscape(vmdkPath)}`
}

type Exec = (cmd: string, timeoutMs?: number) => Promise<{ success: boolean; output?: string; error?: string }>
type Log = (msg: string, level?: "info" | "success" | "warn" | "error") => Promise<void>

/** Stage every downloaded disk, in source order; throws on the first failure. */
export async function stageUnconvertedDisks(a: {
  downloadedDisks: string[]
  outputDir: string
  format: "qcow2" | "raw"
  /** Capacity of the VM's largest disk, for the time a copy may take. */
  largestDiskBytes?: number
  exec: Exec
  log: Log
}): Promise<void> {
  await a.exec(`mkdir -p ${shellEscape(a.outputDir)}`)
  for (const [i, vmdk] of a.downloadedDisks.entries()) {
    const tag = `[Disk ${i + 1}/${a.downloadedDisks.length}]`
    await a.log(`${tag} Writing the downloaded disk as ${a.format}, unchanged...`)
    const r = await a.exec(unconvertedStageCommand(vmdk, a.outputDir, i, a.format), diskCopyTimeoutMs(a.largestDiskBytes))
    if (!r.success) {
      throw new Error(`${tag} Could not write the downloaded disk: ${(r.output || r.error || "unknown error").trim().slice(0, 500)}`)
    }
    await a.log(`${tag} Disk written`, "success")
  }
}

/**
 * The VM configuration virt-v2v would otherwise describe in its output XML,
 * taken from the vCenter inspection instead. The pipeline then merges the
 * source sizing, OS type and NICs into it as it does on the converted path.
 */
export function unconvertedVmConfig(name: string, source: EsxiVmConfig): V2vVmConfig {
  return {
    name,
    memory: source.memoryMB,
    // Cores per socket, as Proxmox counts them (vCPUs = cores x sockets).
    cores: source.numCoresPerSocket || source.numCPU,
    sockets: source.sockets || 1,
    firmware: source.firmware === "efi" ? "efi" : "bios",
    ostype: isWindowsVm(source) ? "win10" : "l26",
    machine: "q35",
    scsihw: "virtio-scsi-single",
    nics: [],
    disks: [],
  }
}

/** NIC model an unconverted guest has a driver for: e1000 on Windows, VirtIO elsewhere. */
export function unconvertedNicModel(source: EsxiVmConfig): "e1000" | "virtio" {
  return isWindowsVm(source) ? "e1000" : "virtio"
}
