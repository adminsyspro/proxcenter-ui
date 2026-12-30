/** What a disk copy gets at least, whatever its size. */
export const DISK_COPY_MIN_TIMEOUT_MS = 4 * 60 * 60 * 1000

/** The slowest storage a copy is still waited for: one busy NFS share, 20 MB/s. */
const SLOWEST_BYTES_PER_MS = (20 * 1048576) / 1000

/**
 * How long to wait for a command that copies a whole disk on the node. The
 * flat four hours this replaces cut off any disk of 5 TB written at less than
 * 360 MB/s, at the very end of a migration that had already run for days
 * (discussion 1657). An unknown size keeps the minimum.
 */
export function diskCopyTimeoutMs(sizeBytes?: number): number {
  if (!sizeBytes || !Number.isFinite(sizeBytes)) return DISK_COPY_MIN_TIMEOUT_MS

  return Math.max(DISK_COPY_MIN_TIMEOUT_MS, Math.ceil(sizeBytes / SLOWEST_BYTES_PER_MS))
}

/** What a whole virt-v2v run gets at least. */
const CONVERSION_MIN_TIMEOUT_MS = 8 * 60 * 60 * 1000

/** The same allowance for a virt-v2v run, which copies every disk of the VM in turn. */
export function conversionTimeoutMs(totalBytes: number): number {
  return Math.max(CONVERSION_MIN_TIMEOUT_MS, diskCopyTimeoutMs(totalBytes))
}
