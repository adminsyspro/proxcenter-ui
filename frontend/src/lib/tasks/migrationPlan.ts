import { pveDriveSize } from '@/lib/proxmox/diskSize'

/**
 * What a live migration has to move in all, known from its start.
 *
 * Proxmox mirrors the local disks one after the other, in no particular
 * order, and writes the size of a disk only once its own copy has begun. The
 * log alone would make the total grow, and the bar go back, at every disk.
 * It does name them up front; the guest configuration gives their sizes.
 */
export interface MigrationPlan {
  /** Bytes per drive ("scsi4"). */
  disks: Map<string, number>
  ramBytes: number
}

// The TPM state is not mirrored: Proxmox copies it like the disk of a stopped guest.
const DRIVE_KEY = /^(?:scsi|virtio|sata|ide|efidisk)\d+$/
// To another cluster: the drives allocated on the target.
const ALLOCATED_DRIVE = /allocating volume for drive '([^']+)'/i
// Inside the cluster: the volumes that are not on shared storage.
const LOCAL_VOLUME = /found local disk '([^']+)' \(attached\)/i

/** Whether the log is the one of a live migration that copies disks. */
export function mirrorsLocalDisks(lines: ReadonlyArray<string>): boolean {
  return lines.some(line => line.includes('starting storage migration'))
}

function namesFound(lines: ReadonlyArray<string>, re: RegExp): Set<string> {
  return new Set(lines.map(line => re.exec(line)?.[1]).filter(name => name !== undefined))
}

export function migrationPlan(lines: ReadonlyArray<string>, config: Readonly<Record<string, unknown>>): MigrationPlan {
  const drives = namesFound(lines, ALLOCATED_DRIVE)
  const volumes = namesFound(lines, LOCAL_VOLUME)
  const disks = new Map<string, number>()

  for (const [key, value] of Object.entries(config)) {
    const drive = String(value)
    if (!DRIVE_KEY.test(key) || drive.includes('media=cdrom')) continue

    const moved = drives.size > 0 ? drives.has(key) : volumes.has(drive.split(',')[0])
    const bytes = moved ? pveDriveSize(drive) : 0
    if (bytes > 0) disks.set(key, bytes)
  }

  // "2048", or "current=2048" since PVE 8.
  const memoryMb = Number(/^(?:current=)?(\d+)/.exec(String(config.memory ?? ''))?.[1] ?? 0)

  return { disks, ramBytes: memoryMb * 1024 ** 2 }
}
