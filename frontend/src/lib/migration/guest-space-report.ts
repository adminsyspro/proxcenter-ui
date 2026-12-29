/**
 * Free space of the guest's system drive as VMware Tools reported it to
 * vSphere (discussion 1657): known before anything is copied, and kept by
 * vSphere once the VM is off. Pure: the migration dialogs, their server checks
 * and the pipelines share it.
 */

/** One filesystem of `guest.disk`. */
export interface GuestDiskUsage { path: string; freeBytes: number }

export interface ReportedSystemDrive {
  /** "C:" on Windows, "/" on Linux. */
  drive: string
  freeMb: number
  /** What virt-v2v asks for there (convert.ml): 100 MB, or 50 MB on a Linux without its own /boot. */
  neededMb: number
  /**
   * `low`: virt-v2v will refuse the guest. `unsure`: a Linux below the figure,
   * for Tools leave out the blocks reserved for root (diskinfo-include-reserved)
   * and virt-v2v counts them.
   */
  room: "enough" | "low" | "unsure"
}

/** Null when Tools never reported the system drive: nothing can be said then. */
export function reportedSystemDrive(disks: readonly GuestDiskUsage[] | undefined): ReportedSystemDrive | null {
  const windows = disks?.find(d => /^c:\\?$/i.test(d.path))
  const system = windows ?? disks?.find(d => d.path === "/")
  if (!disks || !system) return null
  const freeMb = system.freeBytes / 1048576
  const neededMb = windows || disks.some(d => d.path === "/boot") ? 100 : 50
  const short = windows ? "low" : "unsure"

  return { drive: windows ? "C:" : "/", freeMb, neededMb, room: freeMb < neededMb ? short : "enough" }
}

/** What a job log or error says of it. */
export function describeReportedDrive(s: ReportedSystemDrive): string {
  const free = s.freeMb.toFixed(1)
  if (s.room === "unsure") {
    return `According to VMware Tools, ${free} MB are available on ${s.drive} inside the source VM, and the conversion needs at least ${s.neededMb} MB there. ` +
      "The figure leaves out the space reserved for root, so the conversion may still accept the guest"
  }

  return `According to VMware Tools, the drive ${s.drive} inside the source VM is nearly full: ${free} MB free, and the conversion needs at least ${s.neededMb} MB there`
}
