import { executeSSH, shellEscape } from "@/lib/ssh/exec"
import type { Extent } from "./extents"
import { applyTimeoutMs } from "./copy-rate"
import { buildStopCopyCmd, watchCancel } from "./cancel-watch"
import { type SshTarget } from "@/lib/ssh/node-endpoint-core"

/**
 * Diff two ordered lists of fixed-block checksums and return one extent per
 * block whose source hash differs from the target hash. A block present in the
 * source scan but missing from the (shorter) target scan counts as changed, so
 * an under-populated target gets fully copied. Extents are emitted per block;
 * the applier (normalizeExtents) merges adjacent ones and clamps the tail to
 * the disk length. Pure — no I/O.
 */
export function diffChecksums(srcSums: string[], dstSums: string[], blockSize: number): Extent[] {
  const out: Extent[] = []
  for (let i = 0; i < srcSums.length; i++) {
    if (srcSums[i] !== dstSums[i]) out.push({ offset: i * blockSize, length: blockSize })
  }
  return out
}

/**
 * Build a shell command that prints the md5 of each fixed `blockSize` block of
 * `device`, one hash per line, for blocks 0..numBlocks-1. md5 is used purely as
 * a change-detector (not for security); the last block may be short and is
 * hashed as read. The device path is system-generated but escaped defensively.
 */
export function buildBlockChecksumCmd(device: string, blockSize: number, numBlocks: number): string {
  // The leading no-op names the device in the loop's command line, so a
  // cancelled migration can stop this very loop (cancel-watch).
  return `: scan=${shellEscape(device)}; for i in $(seq 0 ${numBlocks - 1}); do ` +
    `dd if=${shellEscape(device)} bs=${blockSize} skip=$i count=1 2>/dev/null | md5sum | cut -d' ' -f1; done`
}

/** Optional streaming controls for a scan, forwarded to executeSSH. */
export interface ScanChecksumOpts {
  /** Fail the scan if no output arrives for this long (see SSHExecOpts). */
  inactivityMs?: number
  /** Called with each raw stdout/stderr chunk as the hashes stream in. */
  onData?: (chunk: string) => void
}

/**
 * Compute per-block checksums of a device on the PVE node. Returns one hash per
 * block (0..numBlocks-1). numBlocks <= 0 short-circuits to an empty list.
 */
export async function scanBlockChecksums(
  connectionId: string,
  nodeIp: SshTarget,
  device: string,
  blockSize: number,
  numBlocks: number,
  opts: ScanChecksumOpts = {},
): Promise<string[]> {
  if (numBlocks <= 0) return []
  // The whole disk is scanned block-by-block, which on a multi-TB disk can run
  // for many minutes; this is the no-CBT fallback where downtime scales with
  // disk size. Give it a generous timeout.
  // The scan reads the whole disk, through the copy rate cap for the source:
  // its budget grows with the disk like an apply command's.
  const res = await executeSSH(connectionId, nodeIp, buildBlockChecksumCmd(device, blockSize, numBlocks), applyTimeoutMs(numBlocks * blockSize), { ...opts, op: 'migration.warm' })
  if (!res.success) throw new Error(`block checksum scan failed on ${device}: ${res.error || res.output}`)
  return (res.output || "").split("\n").map(s => s.trim()).filter(Boolean)
}

/**
 * Checksum fallback detector. Hashes fixed blocks of the source (via the VDDK
 * NBD device) and the target raw device, then returns the changed extents for
 * the applier. Universal and lossless; used when CBT is ineligible or its
 * change map is invalid. The source is stopped (snapshot) before scanning by
 * the caller so the hashes are consistent.
 *
 * `onProgress(scannedBlocks, totalBlocks)` reports live scan progress: each
 * completed hash prints one line, so newlines in the SSH stream count scanned
 * blocks (robust to a chunk splitting mid-line — a partial line has no '\n'
 * yet and is counted when its newline arrives). Source and target are scanned
 * in parallel, hence totalBlocks = 2 * numBlocks.
 */
export async function detectChangedExtentsByChecksum(
  connectionId: string,
  nodeIp: SshTarget,
  srcDevice: string,
  dstDevice: string,
  blockSize: number,
  diskLength: number,
  opts: { inactivityMs?: number; onProgress?: (scannedBlocks: number, totalBlocks: number) => void; cancelled?: () => boolean } = {},
): Promise<Extent[]> {
  const numBlocks = Math.ceil(diskLength / blockSize)
  let srcLines = 0
  let dstLines = 0
  const countLines = (chunk: string) => chunk.split("\n").length - 1
  const report = () => opts.onProgress?.(srcLines + dstLines, 2 * numBlocks)
  const watch = opts.cancelled
    ? watchCancel({ cancelled: opts.cancelled, stop: () => executeSSH(connectionId, nodeIp, buildStopCopyCmd([srcDevice, dstDevice]), undefined, { op: 'migration.warm' }) })
    : null
  const scans = Promise.all([
    scanBlockChecksums(connectionId, nodeIp, srcDevice, blockSize, numBlocks, {
      inactivityMs: opts.inactivityMs,
      onData: chunk => { srcLines += countLines(chunk); report() },
    }),
    scanBlockChecksums(connectionId, nodeIp, dstDevice, blockSize, numBlocks, {
      inactivityMs: opts.inactivityMs,
      onData: chunk => { dstLines += countLines(chunk); report() },
    }),
  ])
  let srcSums: string[]
  let dstSums: string[]
  try {
    [srcSums, dstSums] = await scans
  } catch (e) {
    if (watch?.fired()) throw new Error("Migration cancelled")
    throw e
  } finally {
    watch?.done()
  }
  if (watch?.fired()) throw new Error("Migration cancelled")
  return diffChecksums(srcSums, dstSums, blockSize)
}
