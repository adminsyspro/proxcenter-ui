/**
 * Free space a guest conversion needs on the target node.
 *
 * The conversion writes on the node itself, not on a storage: the qcow2
 * overlays it works on (guest-conversion.ts), and the files virt-v2v and
 * libguestfs keep for themselves. The overlays used to go to /tmp unchecked.
 * On PVE 9 that is a tmpfs, and one that is full makes virt-v2v stop on a bare
 * "No space left on device" with the source already off: the guest then boots
 * without the VirtIO drivers and a Windows loses its static IP.
 *
 * Measured on the lab (virt-v2v 2.6.0, PVE 9): the overlay peaks at 220 to
 * 270 MiB for a freshly installed Windows Server 2022 or 2025 and a Rocky 9.
 * It holds the drivers (190 MiB) and the registry hives, written again whole,
 * so it grows with the age of the server. A production Windows Server 2022
 * ran out of space on a node whose /tmp is capped at 1 GiB, hence the margin.
 *
 * What is checked, before the launch and again before the source is stopped:
 * - /var/tmp holds 2 GiB for virt-v2v: it refuses to start under 1 GiB
 *   ("Minimum free space check in the host" in its manual), then libguestfs
 *   builds its appliance there on the first conversion of a node, 1.3 GiB;
 * - the overlays get 3 GiB on top, in /var/tmp, or in /tmp when only that one
 *   has the room;
 * - /tmp is not full: libguestfs and nbdkit keep their sockets and pid files
 *   there whatever the overlays' directory.
 */
import { executeSSH } from "@/lib/ssh/exec"
import type { SshTarget } from "@/lib/ssh/node-endpoint-core"

const MiB = 1024 ** 2
const GiB = 1024 ** 3

/** Free space virt-v2v and the libguestfs appliance want in /var/tmp. */
export const VIRT_V2V_HOST_BYTES = 2 * GiB
/** Room kept for the overlays of one conversion. */
export const CONVERSION_OVERLAY_BYTES = 3 * GiB
/** Room the sockets and pid files of libguestfs and nbdkit need in /tmp. */
export const NODE_TMP_MIN_BYTES = 64 * MiB
/** A directory under this is what "No space left on device" was about. */
const FULL_BYTES = 64 * MiB

/** Where a conversion may work on the node: on disk first, /tmp being RAM on PVE 9. */
export type ConversionBaseDir = "/var/tmp" | "/tmp"

export interface ConversionSpace {
  ok: boolean
  /** Directory the overlays go to when ok, the one that is short otherwise. */
  dir: ConversionBaseDir
  freeBytes: number
  requiredBytes: number
}

/** One shell line that prints `v2v-space=<dir>,<free bytes>,<mount point>` for both directories. Only reads. */
export function conversionSpaceCommand(): string {
  return `for d in /var/tmp /tmp; do df -P -B1 "$d" 2>/dev/null | awk -v d="$d" 'NR==2{print "v2v-space=" d "," $4 "," $6}'; done`
}

function readDirectories(output: string): Map<string, { free: number; mount: string }> {
  const dirs = new Map<string, { free: number; mount: string }>()
  for (const token of output.split(/\s+/)) {
    const m = /^v2v-space=(\/var\/tmp|\/tmp),(\d+),(\S+)$/.exec(token)
    if (m) dirs.set(m[1], { free: Number(m[2]), mount: m[3] })
  }
  return dirs
}

/**
 * Verdict from the output of conversionSpaceCommand; undefined when the node
 * did not answer for both directories, which is never read as a shortage.
 * `overlays: false` is a migration test, whose overlays live on the storage
 * the operator picked.
 */
export function conversionSpaceOf(output: string, opts: { overlays?: boolean } = {}): ConversionSpace | undefined {
  const dirs = readDirectories(output)
  const varTmp = dirs.get("/var/tmp")
  const tmp = dirs.get("/tmp")
  if (!varTmp || !tmp) return undefined
  if (tmp.free < NODE_TMP_MIN_BYTES) return { ok: false, dir: "/tmp", freeBytes: tmp.free, requiredBytes: NODE_TMP_MIN_BYTES }
  const overlayBytes = opts.overlays === false ? 0 : CONVERSION_OVERLAY_BYTES
  const onVarTmp = { dir: "/var/tmp" as const, freeBytes: varTmp.free, requiredBytes: VIRT_V2V_HOST_BYTES + overlayBytes }
  if (varTmp.free >= onVarTmp.requiredBytes) return { ok: true, ...onVarTmp }
  const tmpBytes = overlayBytes + NODE_TMP_MIN_BYTES
  if (varTmp.free >= VIRT_V2V_HOST_BYTES && tmp.mount !== varTmp.mount && tmp.free >= tmpBytes) {
    return { ok: true, dir: "/tmp", freeBytes: tmp.free, requiredBytes: tmpBytes }
  }
  return { ok: false, ...onVarTmp }
}

/** As the rest of the job log writes sizes: "GB" for 2^30 bytes. */
const size = (bytes: number) => bytes >= GiB ? `${(bytes / GiB).toFixed(1)} GB` : `${Math.floor(bytes / MiB)} MB`

/** The shortage in one sentence without a final dot, for the job log. */
export function describeSpaceShortage(s: ConversionSpace): string {
  return `${s.dir} on the target node has ${size(s.freeBytes)} free and the guest conversion needs ${size(s.requiredBytes)}`
}

/** The directory of the node that is full, once a conversion stopped for lack of space; null when neither is. */
export function fullNodeDirectory(output: string): string | null {
  for (const [dir, { free }] of readDirectories(output)) {
    if (free < FULL_BYTES) return `${dir} on the target node is full (${size(free)} free)`
  }
  return null
}

/** Ask the node now. Never throws: a node that does not answer is undefined, not short of space. */
export async function probeConversionSpace(connectionId: string, nodeIp: SshTarget): Promise<ConversionSpace | undefined> {
  const res = await executeSSH(connectionId, nodeIp, conversionSpaceCommand(), undefined, { op: 'migration.warm', readOnly: true }).catch(() => null)
  return res?.success ? conversionSpaceOf(res.output || "") : undefined
}
