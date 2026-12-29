import { shellEscape } from "@/lib/ssh/exec"
import { runDetachedProbe, type NodeShell } from "./inspection-probe"
import { diskFormatOf } from "./disk-format"

/**
 * Free space inside the guest, which virt-v2v needs to install its drivers
 * (discussion 1657).
 *
 * virt-v2v refuses a guest whose system drive is nearly full, and says so in
 * words that read as a full Proxmox storage. On the vCenter path it only looks
 * once every disk is on the node: a 60 GB system disk with 20 MB left cost two
 * days of downloading the 5 TB disk next to it. The probe reads the same figure
 * as soon as the system disk is there, read-only, with one libguestfs appliance
 * on the node (6 s on the lab) and no Proxmox API call.
 */

const mb = (n: number) => n.toFixed(1)

function describeLowSpace(mount: string, freeMb: string, neededMb: string): string {
  const where = mount === "/" ? "the system drive inside the source VM (C: on Windows, / on Linux)" : `the filesystem ${mount} inside the source VM`

  return `${where} is nearly full: ${freeMb} MB free, and the conversion needs at least ${neededMb} MB there`
}

/** What virt-v2v's log says of a guest without room for the conversion, null for any other failure. */
export function lowGuestSpaceCause(log: string): string | null {
  const m = /not enough free space for conversion on filesystem [‘'"]([^’'"\n]+)[’'"]\.\s+([\d.]+) MB free < (\d+) MB needed/.exec(log)

  return m ? describeLowSpace(m[1], m[2], m[3]) : null
}

/** Seconds the appliance may take to open the disk and find the system, then to answer each question. */
const OPEN_TIMEOUT_SEC = 180
const CALL_TIMEOUT_SEC = 30

/**
 * Bash lines that print, for the system found on this one disk, `type <os>`,
 * `mount <device>: <path>` per filesystem, `vfs <statvfs line>` for / and
 * `end`; `none` when the disk holds no system libguestfs can mount by itself.
 * The disk is only ever opened read-only, in the format its name gives.
 */
export function guestSpaceProbeScript(disk: string): string {
  return [
    "(",
    "export LIBGUESTFS_BACKEND=direct",
    "unset GUESTFISH_PID",
    `g() { timeout ${CALL_TIMEOUT_SEC} guestfish --remote -- "$@" 2>&1; }`,
    `eval "$(timeout ${OPEN_TIMEOUT_SEC} guestfish --listen --ro --format=${diskFormatOf(disk)} -a ${shellEscape(disk)} -i < /dev/null 2>/dev/null)"`,
    'if [ -z "$GUESTFISH_PID" ]; then echo none; exit 0; fi',
    'echo "type $(g inspect-get-type "$(g inspect-get-roots)")"',
    "g mountpoints | sed 's/^/mount /'",
    "g statvfs / | sed 's/^/vfs /'",
    "echo end",
    "g exit > /dev/null",
    ")",
  ].join("\n")
}

/**
 * The free space of / and what virt-v2v asks for on it (convert.ml, the same
 * from 2.0 to 2.6): 100 MB, or 50 MB on a Linux without its own /boot. Null when
 * the report holds no verdict. A /boot on a disk that is not there yet reads as
 * the lower figure, so the probe never refuses what virt-v2v would accept.
 */
export function parseGuestSpaceProbe(report: string): { freeMb: number; neededMb: number } | null {
  const lines = report.split("\n").map(l => l.trim())
  const figure = (name: string) => Number(lines.find(l => l.startsWith(`vfs ${name}: `))?.split(": ")[1] ?? Number.NaN)
  const freeMb = figure("bsize") * figure("bfree") / 1048576
  if (!lines.includes("end") || !Number.isFinite(freeMb)) return null
  const separateBoot = lines.some(l => l.startsWith("mount ") && l.endsWith(": /boot"))

  return { freeMb, neededMb: lines.includes("type windows") || separateBoot ? 100 : 50 }
}

const PROBE_TIMEOUT_MS = 6 * 60 * 1000

export type SystemDriveSpace = { ok: true; freeMb: number } | { ok: false; cause: string }

/** Whether the system on this disk has room for the conversion; null when the probe cannot tell. */
export async function checkSystemDriveSpace(ssh: NodeShell, workDir: string, disk: string, opts: { pollMs?: number } = {}): Promise<SystemDriveSpace | null> {
  const report = await runDetachedProbe(ssh, workDir, "space-probe", guestSpaceProbeScript(disk), { timeoutMs: PROBE_TIMEOUT_MS, ...opts })
  const space = report === null ? null : parseGuestSpaceProbe(report)
  if (!space) return null
  if (space.freeMb >= space.neededMb) return { ok: true, freeMb: space.freeMb }

  return { ok: false, cause: describeLowSpace("/", mb(space.freeMb), String(space.neededMb)) }
}
