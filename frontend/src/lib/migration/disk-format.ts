import { shellEscape } from "@/lib/ssh/exec"

/** Image formats the cold pipelines hand to QEMU and libguestfs, by their QEMU driver name. */
export type DiskFormat = "raw" | "qcow2" | "vmdk" | "vhdx" | "vpc"

const BY_EXTENSION: Record<string, DiskFormat> = {
  qcow2: "qcow2", vmdk: "vmdk", vhdx: "vhdx", avhdx: "vhdx", vhd: "vpc", avhd: "vpc",
}

/**
 * The format of a source disk file, from its name. Every tool that opens a
 * disk is told its format: the content of a raw disk belongs to the guest, so
 * it is never read to find out. Anything without a known extension is raw.
 */
export function diskFormatOf(path: string): DiskFormat {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ""

  return BY_EXTENSION[ext] ?? "raw"
}

/** Reads a downloaded file as qcow2, whatever its content says, without opening another file. */
export function qcow2InfoCommand(path: string): string {
  return `qemu-img info -f qcow2 --output=json ${shellEscape(path)} 2>&1`
}

/** Reads a downloaded file as VMDK, whatever its content says, without opening another file. */
export function vmdkInfoCommand(path: string): string {
  return `qemu-img info -f vmdk --output=json ${shellEscape(path)} 2>&1`
}

/** What `qemu-img info --output=json` says of an image of this format that names no parent, null otherwise. */
function standaloneInfo(output: string | undefined, format: DiskFormat): Record<string, any> | null {
  const text = output ?? ""
  const start = text.indexOf("{")
  if (start < 0) return null
  try {
    const info = JSON.parse(text.slice(start, text.lastIndexOf("}") + 1))

    return info.format === format && !info["backing-filename"] && !info["full-backing-filename"] ? info : null
  } catch {
    return null
  }
}

/** Whether qcow2InfoCommand's answer describes a qcow2 image that stands alone: no backing file, no external data file. */
export function isStandaloneQcow2(output: string | undefined): boolean {
  const info = standaloneInfo(output, "qcow2")

  return info !== null && !info["format-specific"]?.data?.["data-file"]
}

/** Whether vmdkInfoCommand's answer describes a VMDK that stands alone: no parent, and its data in the file itself. */
export function isStandaloneVmdk(output: string | undefined, path: string): boolean {
  const extents = standaloneInfo(output, "vmdk")?.["format-specific"]?.data?.extents

  return Array.isArray(extents) && extents.length > 0 && extents.every(e => e?.filename === path)
}
