/**
 * Whether a block volume that was just allocated already reads as zero.
 *
 * When it does, a disk copy can skip the zeros of its source
 * (`qemu-img convert --target-is-zero`). When it does not, every zero has to be
 * written, or the guest would find what the blocks held before. Writing them
 * needlessly is not harmless: LVM-thin then allocates the whole volume, so a
 * mostly empty 5 TB disk takes 5 TB of the pool (discussion 1657).
 */
import { executeSSH, shellEscape } from "@/lib/ssh/exec"
import { type SshTarget } from "@/lib/ssh/node-endpoint-core"

export async function freshVolumeReadsAsZero(a: {
  connectionId: string
  nodeIp: SshTarget
  storageType: string
  devicePath: string
}): Promise<boolean> {
  if (a.storageType === "zfspool" || a.storageType === "rbd") return true
  if (a.storageType !== "lvmthin") return false
  // A pool created with zeroing off (lvcreate -Zn) hands out chunks with their
  // old content around whatever is written first: LVM says which kind it is.
  const res = await executeSSH(
    a.connectionId, a.nodeIp,
    `lvs --noheadings -o zero ${shellEscape(a.devicePath)} 2>/dev/null`, undefined, { op: "migration.v2v" },
  )
  return res.success && res.output?.trim() === "zero"
}
