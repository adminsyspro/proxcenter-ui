import { executeSSH } from "@/lib/ssh/exec"
import { type SshTarget } from "@/lib/ssh/node-endpoint-core"

/** Read-only; the orchestrator accepts it word for word. */
export const NODE_BOOT_CMD = "cat /proc/sys/kernel/random/boot_id"

/** A loaded node can take over 30 s to answer (#1028), and the final pass is not retried. */
const NODE_BOOT_READ_ATTEMPTS = 3
const NODE_BOOT_READ_TIMEOUT_MS = 60_000
export const NODE_BOOT_READ_RETRY_MS = 5000

const BOOT_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/m

/**
 * The node restarted since the target disks were created. Their device paths
 * may be stale (/dev/rbdN can now be another VM's disk) and the last blocks
 * written may be lost, so the copy cannot go on: never retried.
 */
export class NodeRestartedError extends Error {
  constructor() {
    super("The Proxmox node restarted during the migration, so the copy on the target can no longer be trusted and the migration stops here. Check that the source VM is running, then start the migration again")
    this.name = "NodeRestartedError"
  }
}

const bootIds = new Map<string, string>()

async function readBootId(connectionId: string, nodeIp: SshTarget): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const res = await executeSSH(connectionId, nodeIp, NODE_BOOT_CMD, NODE_BOOT_READ_TIMEOUT_MS, { op: 'migration.warm' })
    const id = res.success ? BOOT_ID_RE.exec((res.output ?? "").replaceAll("\r", ""))?.[0] : undefined
    if (id) return id
    if (attempt >= NODE_BOOT_READ_ATTEMPTS) throw new Error(`could not read the boot id of the Proxmox node: ${res.error || res.output || "no answer"}`)
    await new Promise(r => setTimeout(r, NODE_BOOT_READ_RETRY_MS))
  }
}

/** Before the target disks are created: the boot their device paths belong to. */
export async function rememberNodeBoot(jobId: string, connectionId: string, nodeIp: SshTarget): Promise<void> {
  bootIds.set(jobId, await readBootId(connectionId, nodeIp))
}

/**
 * Before every write to a target disk, before the source is stopped for the
 * copy, and before the target is attached. An unreachable node is an ordinary error,
 * which the copy retries.
 */
export async function assertNodeNotRestarted(jobId: string, connectionId: string, nodeIp: SshTarget): Promise<void> {
  const expected = bootIds.get(jobId)
  if (expected && await readBootId(connectionId, nodeIp) !== expected) throw new NodeRestartedError()
}

/**
 * Before a cleanup: after a restart, the /dev/rbdN of this job may be mapped by
 * another VM or job, and must not be unmapped. Never throws.
 */
export async function dropStaleMappings(jobId: string, connectionId: string, nodeIp: SshTarget, volumes: { rbdMapped?: boolean }[]): Promise<void> {
  const mapped = volumes.filter(v => v.rbdMapped)
  if (!nodeIp || mapped.length === 0) return
  const restarted = await assertNodeNotRestarted(jobId, connectionId, nodeIp).then(() => false, e => e instanceof NodeRestartedError)
  if (restarted) for (const v of mapped) v.rbdMapped = false
}

export function forgetNodeBoot(jobId: string): void {
  bootIds.delete(jobId)
}
