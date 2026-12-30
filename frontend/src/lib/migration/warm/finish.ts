import { keepTargetVm, volumesToFree, volumesToKeep, PVESM_FREE_TIMEOUT_MS, type AllocatedVolume } from "../pvesm-alloc"
import { destroyPveVm, pveSetVmConfig } from "../pve-vm-config"
import { withKeptNote } from "@/lib/proxmox/unreferencedDisks"
import { convertDisksToQcow2 } from "../qcow2-convert"
import { startMigratedVm } from "../start-migrated-vm"
import { verifyDiskIntegrity, type FaultInjection, type IntegritySettings } from "../integrity"
import { scanBlockChecksums } from "./checksum-detector"
import { updateJob, appendLog } from "./job-control"
import { type SshTarget } from "@/lib/ssh/node-endpoint-core"
import { executeSSH, shellEscape } from "@/lib/ssh/exec"

/**
 * Attach the copied volumes to the target VM, optionally start it, then run the
 * opt-in qcow2 conversion. The attach is fatal (never boot a VM with unattached
 * disks); neither the start nor the conversion fails the migration.
 */
export async function attachDisksAndBoot(a: {
  jobId: string; pveConn: any; node: string; vmid: number; diskCount: number
  /** Target slot per disk and the boot slot, both from the hardware mapper (IDE/SATA sources keep their bus). */
  diskSlots: string[]; bootDiskSlot: string
  allocatedVolumes: AllocatedVolume[]; startAfterMigration: boolean; convertDisksToQcow2: boolean; targetStorage: string
  /** NIC values to set with the attach, when the cutover changed them (VirtIO after a guest conversion, #1000). */
  nets?: Record<string, string>
  /** Drive options of disk i on its slot (ui#1331), appended to its volume id. */
  driveOpts?: (i: number, slot: string) => string
}): Promise<void> {
  const { jobId, pveConn, node, vmid, diskCount, diskSlots, bootDiskSlot, allocatedVolumes, startAfterMigration, targetStorage } = a
  await appendLog(jobId, "Attaching target disks…")

  const reconfig = new URLSearchParams()
  const slots: string[] = []
  for (let i = 0; i < diskCount; i++) {
    const slot = diskSlots[i] ?? (i === 0 ? bootDiskSlot : `scsi${i}`)
    slots.push(slot)
    reconfig.set(slot, `${allocatedVolumes[i].volumeId}${a.driveOpts?.(i, slot) ?? ""}`)
  }
  reconfig.set("boot", `order=${bootDiskSlot}`)
  for (const [key, value] of Object.entries(a.nets ?? {})) reconfig.set(key, value)
  try {
    await pveSetVmConfig(pveConn, node, vmid, reconfig)
  } catch (e: any) {
    // Attach is fatal at cutover (section 8): do NOT start a VM with unattached disks.
    throw new Error(`FATAL: could not attach target disks at cutover: ${e?.message || e}`)
  }
  for (const v of allocatedVolumes) v.attached = true
  await appendLog(jobId, `Attached ${diskCount} disk(s) as ${slots.join(", ")}; boot order ${bootDiskSlot}`, "success")

  if (startAfterMigration) {
    await startMigratedVm({ conn: pveConn, node, vmid, log: (m, l) => appendLog(jobId, m, l), startedMessage: "Target VM started" })
  }

  // Post-cutover qcow2 conversion (#595): runs after the disks are attached
  // and after the optional start — on a running VM PVE does move_disk as a
  // live drive-mirror, no extra downtime. The helper gates itself (opt-in,
  // storage default format, free space) and NEVER throws: a conversion
  // problem leaves the disks raw, not the migration failed.
  await convertDisksToQcow2({
    enabled: a.convertDisksToQcow2,
    conn: pveConn, node, vmid,
    targetStorage, volumes: allocatedVolumes,
    log: (m, l) => appendLog(jobId, m, l),
    setPhase: p => updateJob(jobId, "converting_disks", { progress: p }),
  })
}

/**
 * Sampled first-block checksum of one disk, source vs target (defense in depth,
 * never a hard failure). Still used by the XCP-ng warm pipeline; the VMware
 * warm pipeline runs the blocking verifyWarmDiskIntegrity below instead.
 */
export async function verifySampledFirstBlock(a: {
  jobId: string; connectionId: string; nodeIp: SshTarget; diskIndex: number; dev: string
  openReader: () => Promise<{ nbdDev: string; close: () => Promise<void> }>
}): Promise<void> {
  const { jobId, connectionId, nodeIp, diskIndex: i, dev } = a
  try {
    const reader = await a.openReader()
    try {
      const [src, dst] = await Promise.all([
        scanBlockChecksums(connectionId, nodeIp, reader.nbdDev, 256 * 1024 * 1024, 1),
        scanBlockChecksums(connectionId, nodeIp, dev, 256 * 1024 * 1024, 1),
      ])
      if (src[0] && dst[0] && src[0] !== dst[0]) {
        await appendLog(jobId, `Verify: disk ${i + 1} first-block checksum differs (source vs target) — investigate before relying on the copy`, "warn")
      } else {
        await appendLog(jobId, `Verify: disk ${i + 1} sampled block matches`, "success")
      }
    } finally {
      await reader.close().catch(() => {})
    }
  } catch (e: any) {
    await appendLog(jobId, `Verify (sampled) skipped on disk ${i + 1}: ${e?.message || e}`, "warn")
  }
}

/**
 * Failure cleanup for the target VM a warm job created (roadmap#57).
 *
 * Before any copy completes, the VM is an empty shell: leaving it behind blocks
 * the VMID, so a retry with the same target VMID fails until someone removes it
 * by hand. Once a volume holds a completed copy the VM is kept, together with
 * that volume (#612), and the log says so, unless the operator cancelled and
 * asked to remove the target (`removeCopies`). Never throws.
 */
export async function removeTargetVmOnFailure(a: {
  jobId: string; pveConn: any; node: string; vmid: number; allocatedVolumes: AllocatedVolume[]; removeCopies?: boolean
}): Promise<void> {
  const { jobId, pveConn, node, vmid, allocatedVolumes } = a
  const removeCopies = a.removeCopies === true
  if (keepTargetVm(allocatedVolumes, { removeCopies })) {
    await appendLog(jobId, `Kept target VM ${vmid}: it holds a completed copy of the source disk. Remove it with 'qm destroy ${vmid} --purge --destroy-unreferenced-disks' if you do not want it.`, "warn").catch(() => {})
    return
  }
  try {
    const disks = await destroyPveVm(pveConn, node, vmid)
    const held = removeCopies && keepTargetVm(allocatedVolumes)
    const removed = held ? `Removed target VM ${vmid} and the copy it held, as asked when cancelling` : `Removed target VM ${vmid} created by this migration`
    await appendLog(jobId, withKeptNote(removed, disks), "warn").catch(() => {})
  } catch (e: any) {
    const msg = e?.message || String(e)
    // PVE answers a missing guest config with a 500: nothing is left behind.
    if (/does not exist/i.test(msg)) return
    await appendLog(jobId, `Could not remove target VM ${vmid}: ${msg}. Remove it with 'qm destroy ${vmid} --purge --destroy-unreferenced-disks' before retrying with the same VMID.`, "warn").catch(() => {})
  }
}

/**
 * Release the kernel RBD mappings the copy used (roadmap#57).
 *
 * The cold pipelines unmap once they have written a disk; warm only did it for a
 * volume it freed after a failure, so every successful warm migration to Ceph,
 * and every volume kept after one (#612), left a `/dev/rbdN` behind on the node.
 * Call it before the attach: on a KRBD storage PVE maps the image itself when
 * the VM starts, and `rbd unmap` refuses a device still in use anyway. Never throws.
 */
export async function unmapTargetVolumes(connectionId: string, nodeIp: SshTarget, allocatedVolumes: AllocatedVolume[]): Promise<void> {
  if (!nodeIp) return
  for (const v of allocatedVolumes) {
    if (!v.rbdMapped || !v.devicePath) continue
    const r = await executeSSH(connectionId, nodeIp, `rbd unmap ${shellEscape(v.devicePath)} 2>/dev/null`, undefined, { op: 'migration.warm' }).catch(() => null)
    if (r?.success) v.rbdMapped = false
  }
}

/**
 * Failure cleanup of the target volumes, shared by the warm pipelines: unmap
 * every RBD volume (a kept one too), free the ones the VM never referenced,
 * and log each completed copy kept (#612), or removed when the operator
 * cancelled and asked for it. Never throws.
 */
export async function releaseTargetVolumes(a: {
  jobId: string; connectionId: string; nodeIp: SshTarget; allocatedVolumes: AllocatedVolume[]; removeCopies: boolean
}): Promise<void> {
  const { jobId, connectionId, nodeIp, allocatedVolumes, removeCopies } = a
  // nodeIp is empty when the job failed before planning: nothing was allocated on the node.
  if (!nodeIp) return
  await unmapTargetVolumes(connectionId, nodeIp, allocatedVolumes)
  for (const v of volumesToFree(allocatedVolumes, { removeCopies })) {
    // A `saferemove` LVM storage zeroes the volume before removing it, which takes
    // far longer than the 30 s executeSSH default.
    const r = await executeSSH(connectionId, nodeIp, `pvesm free ${shellEscape(v.volumeId)} 2>/dev/null`, PVESM_FREE_TIMEOUT_MS, { op: 'migration.warm' }).catch((e: any) => ({ success: false, output: "", error: e?.message || String(e) }))
    if (!v.copied) continue
    const line = r.success
      ? `Removed target volume ${v.volumeId}, as asked when cancelling`
      : `Could not remove target volume ${v.volumeId} (${r.error || r.output || "pvesm free failed"}): remove it from the storage`
    await appendLog(jobId, line, "warn").catch(() => {})
  }
  // Volumes holding a completed copy are deliberately NOT freed on a failure: the
  // copy is bootable and worth hours of transfer, and deleting it on a post-copy
  // failure is what destroyed 3.4 TB on a customer cluster (#612). Say so in the
  // job log, one line per volume, so nothing silently lingers on the storage.
  for (const v of volumesToKeep(allocatedVolumes, { removeCopies })) {
    await appendLog(jobId, `Kept target volume ${v.volumeId}: it holds a completed copy of the source disk. Remove it manually from the storage if you do not want it.`, "warn").catch(() => {})
  }
}

/**
 * Post-cutover integrity check of one disk, source vs target (roadmap#1): the
 * first, the last and N spread regions are hashed on both sides, and any
 * difference, or a region that cannot be read, throws and fails the job before
 * the disks are attached. The source is powered off at this point, so its
 * current disk is the cutover state. `openReader` exposes the source disk as a
 * block device on the node; the source-specific reader stays with the caller.
 * Replaces the former first-256-MiB md5 sample that only logged a warning.
 */
export async function verifyWarmDiskIntegrity(a: {
  jobId: string; connectionId: string; nodeIp: SshTarget; diskIndex: number; dev: string
  capacityBytes: number; settings: IntegritySettings; fault?: FaultInjection | null
  openReader: () => Promise<{ nbdDev: string; close: () => Promise<void> }>
}): Promise<void> {
  const { jobId, connectionId, nodeIp, diskIndex: i, dev } = a
  if (!a.settings.enabled) {
    await appendLog(jobId, `Integrity check disabled on the target cluster (Settings > Connections > Migrations tab): disk ${i + 1} is handed over unverified`, "warn")
    return
  }
  let reader: { nbdDev: string; close: () => Promise<void> }
  try {
    reader = await a.openReader()
  } catch (e: any) {
    // Blocking by design: a disk that cannot be re-read on the source cannot be
    // verified, and the check exists to never hand over an unverified copy.
    throw new Error(`Integrity check could not open the source disk ${i + 1} for verification: ${e?.message || e}. The copied volumes are kept; retry once the source is reachable, or disable the check on the target cluster (Settings > Connections > Migrations tab).`)
  }
  try {
    await verifyDiskIntegrity({
      connectionId, nodeIp, diskIndex: i, diskLabel: `Disk ${i + 1}`, capacityBytes: a.capacityBytes,
      source: { kind: "raw", path: reader.nbdDev }, target: { kind: "raw", path: dev },
      settings: a.settings, fault: a.fault,
      log: (m, l) => appendLog(jobId, m, l),
    })
  } finally {
    await reader.close().catch(() => {})
  }
}
