/**
 * Locate a Hyper-V VM's disk files on the mounted SMB share before virt-v2v
 * runs. The dialog derives `/mnt/hyperv/...` paths from what the host reports,
 * but the share may point elsewhere than expected (older connections mapped
 * the basename only, users move disks, shares get re-created). So each path is
 * checked on the node and, when missing, searched by file name under the
 * mount. Ambiguity is an error: silently picking one of two same-named VHDX
 * files would migrate the wrong VM.
 */

import { HYPERV_MOUNT_ROOT, hypervDiskBasename } from "@/lib/hyperv/diskPaths"
import { shellEscape } from "@/lib/ssh/exec"

export interface HypervDiskExecResult {
  success: boolean
  output?: string
}

export type HypervDiskExec = (command: string) => Promise<HypervDiskExecResult>

export interface HypervDiskResolution {
  /** Paths to hand to virt-v2v, same order as the input. */
  paths: string[]
  /** One line per path that had to be relocated, for the job log. */
  notes: string[]
}

const DISK_GLOB = String.raw`\( -iname "*.vhdx" -o -iname "*.vhd" -o -iname "*.avhdx" \)`

/**
 * The orchestrator allowlist admits `find /mnt/hyperv-` by prefix, so the
 * mount root goes on the command line bare when it is a plain path; quoting it
 * would push every scan onto the ssh2 fallback.
 */
function findRoot(mountRoot: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(mountRoot) ? mountRoot : shellEscape(mountRoot)
}

function lines(output: string | undefined): string[] {
  return (output || "").split("\n").map(l => l.trim()).filter(l => l.startsWith("/"))
}

/**
 * Where a job mounts the share of its source: its own mount point, for as long
 * as it runs. Two jobs on a node may read shares of the same layout from two
 * hosts, and would otherwise take each other's disks.
 */
export function hypervJobMountRoot(jobId: string): string {
  return `${HYPERV_MOUNT_ROOT}-${jobId.replaceAll(/[^A-Za-z0-9_-]/g, "_")}`
}

/** `path` with the root it starts with replaced. */
const reroot = (path: string, from: string, to: string) => `${to}${path.slice(from.length)}`

/** Hyper-V has no other disk format, and those name no other file a tool of the node would open. */
const HYPERV_DISK_RE = /\.a?vhdx?$/i

function isUnder(root: string, path: unknown): path is string {
  return typeof path === "string" && path.startsWith(`${root}/`) && !/[\u0000-\u001f\u007f]/.test(path) && !path.split("/").some(s => s === "." || s === "..")
}

/**
 * Refuses a path that is not a Hyper-V disk under the mount. The host writes
 * these paths and the caller may edit them, while the tools that open them run
 * as root on the node.
 */
export function assertHypervDiskPaths(paths: string[]): void {
  for (const path of paths) {
    if (!isUnder(HYPERV_MOUNT_ROOT, path)) throw new Error(`${JSON.stringify(path)} is not a path of the Hyper-V share, which starts with ${HYPERV_MOUNT_ROOT}/`)
    if (!HYPERV_DISK_RE.test(path)) throw new Error(`${path} cannot be migrated: only VHDX and VHD disks can`)
  }
}

/**
 * `requested` and the messages use the paths of the dialog, under
 * HYPERV_MOUNT_ROOT; `paths` are those of the job, under `mountRoot`.
 */
export async function resolveHypervDiskPaths(
  requested: string[],
  exec: HypervDiskExec,
  mountRoot: string = HYPERV_MOUNT_ROOT,
): Promise<HypervDiskResolution> {
  const paths: string[] = []
  const notes: string[] = []

  assertHypervDiskPaths(requested)
  const shown = (path: string) => reroot(path, mountRoot, HYPERV_MOUNT_ROOT)

  // Whether the file exists, once its links are followed: they must not leave the share.
  const isFile = async (path: string): Promise<boolean> => {
    const { output } = await exec(`test -f ${shellEscape(path)} && realpath -e -- ${shellEscape(mountRoot)} ${shellEscape(path)} || echo no`)
    const [root, ...real] = (output ?? "").trim().split("\n")
    if (!root?.startsWith("/")) return false
    if (!isUnder(root, real.join("\n"))) throw new Error(`${shown(path)} leads outside the Hyper-V share`)

    return true
  }

  for (const requestedPath of requested) {
    const mountedPath = reroot(requestedPath, HYPERV_MOUNT_ROOT, mountRoot)
    if (await isFile(mountedPath)) {
      paths.push(mountedPath)
      continue
    }

    const fileName = hypervDiskBasename(requestedPath)
    const found = await exec(
      `find ${findRoot(mountRoot)} -type f -iname ${shellEscape(fileName.replaceAll(/[\\*?[]/g, String.raw`\$&`))} 2>/dev/null || true`,
    )
    const candidates = lines(found.output).filter(c => isUnder(mountRoot, c))

    if (candidates.length === 1 && await isFile(candidates[0])) {
      paths.push(candidates[0])
      notes.push(`${requestedPath} not found, using ${shown(candidates[0])}`)
      continue
    }

    if (candidates.length > 1) {
      throw new Error(
        `Several files named ${fileName} exist on the Hyper-V share (${candidates.map(shown).join(", ")}). ` +
        `Enter the exact path of the disk to migrate in the VHDX Disk Paths field.`,
      )
    }

    const inventory = await exec(
      `find ${findRoot(mountRoot)} -type f ${DISK_GLOB} 2>/dev/null | head -40 || true`,
    )
    const available = lines(inventory.output)
    const hint = available.length > 0
      ? `Disk files visible on the share: ${available.map(shown).join(", ")}`
      : `No VHDX/VHD file is visible on the share at all: check that the SMB share exposes the folder holding the VM disks.`
    throw new Error(`Disk file not found on the Hyper-V share: ${requestedPath} (${fileName} is nowhere under ${HYPERV_MOUNT_ROOT}). ${hint}`)
  }

  return { paths, notes }
}
