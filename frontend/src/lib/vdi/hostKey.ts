/**
 * The SSH host key of a desktop, read through its QEMU guest agent
 * (roadmap#285). Only trustworthy while nobody has had the desktop: the
 * reconciler asks before a desktop is ever handed out (hostKeySteps.ts).
 *
 * cloud-init regenerates the host keys on the first boot of a clone, so the
 * key files are read once it has finished, never before.
 */
import { createHash } from "node:crypto"

import { agentExec, type AgentTarget } from "@/lib/guestFileRestore/writers/agent"
import { pveFetch } from "@/lib/proxmox/client"

export type HostKeyRead = { status: "pending" } | { status: "ok"; fingerprint: string } | { status: "failed"; code: string }

const PENDING: HostKeyRead = { status: "pending" }
const failed = (code: string): HostKeyRead => ({ status: "failed", code })

/** Public key files in the order the portal prefers their algorithms. */
const KEY_FILES = ["ed25519", "ecdsa", "rsa"].map(k => `/etc/ssh/ssh_host_${k}_key.pub`)
const CLOUD_INIT_TIMEOUT_MS = 10_000

const NO_SUCH_FILE = /no such file/i
const NO_SUCH_PROGRAM = /failed to execute child process|no such file/i

/** The guest, or PVE on its behalf, answered that nothing can be asked of it yet. Any other failure is a question that never reached it. */
const AGENT_SILENT = /guest agent is not running|no qemu guest agent|qga command '[\w-]+' failed - got timeout|guest command timed out|VM \d+ (is )?not running|has been disabled/i

const text = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * Fingerprint of a public key line (`ssh-ed25519 AAAA... comment`), written as
 * the portal does: `SHA256:` and unpadded base64. Null when it is not one.
 */
export function fingerprintOf(publicKeyLine: string): string | null {
  const [type, encoded] = publicKeyLine.trim().split(/\s+/)
  if (!type || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null
  const key = Buffer.from(encoded, "base64")
  // The key is a list of fields, each after its length on 4 bytes; the first one repeats the type.
  const fields: Buffer[] = []
  let at = 0
  while (at < key.length) {
    if (at + 4 > key.length) return null
    const end = at + 4 + key.readUInt32BE(at)
    if (end > key.length) return null
    fields.push(key.subarray(at + 4, end))
    at = end
  }
  if (fields.length < 2 || fields[0].toString("latin1") !== type) return null
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`
}

/**
 * One look at a desktop that is booting; never waits for it. `pending` is an
 * answer a later look may change: no agent yet, cloud-init still working.
 * Throws when there was no answer at all (Proxmox out of reach, a refusal).
 */
export async function readHostKey(target: AgentTarget, signal: AbortSignal): Promise<HostKeyRead> {
  let out: string
  try {
    out = (await agentExec(target, ["cloud-init", "status"], undefined, signal, CLOUD_INIT_TIMEOUT_MS)).out
  } catch (e) {
    if (NO_SUCH_PROGRAM.test(text(e))) return failed("host_key_no_cloud_init")
    if (AGENT_SILENT.test(text(e))) return PENDING
    throw e
  }
  // The printed status, not the exit code: recent versions exit 2 on a
  // recoverable error, with cloud-init done all the same.
  const status = /^\s*status:\s*(.+?)\s*$/m.exec(out)?.[1] ?? ""
  if (status === "disabled") return failed("host_key_no_cloud_init")
  if (status.startsWith("error")) return failed("host_key_cloud_init")
  if (status !== "done" && status !== "degraded done") return PENDING

  for (const file of KEY_FILES) {
    let content: string
    try {
      const path = `/nodes/${encodeURIComponent(target.node)}/qemu/${target.vmid}/agent/file-read?file=${encodeURIComponent(file)}`
      content = String((await pveFetch<{ content?: string } | null>(target.conn, path, { signal }))?.content ?? "")
    } catch (e) {
      if (NO_SUCH_FILE.test(text(e))) continue
      if (AGENT_SILENT.test(text(e))) return PENDING
      throw e
    }
    // The first file present is the key SSH offers first: when it holds none,
    // pinning the next one would lock every user out.
    const fingerprint = fingerprintOf(content)
    return fingerprint ? { status: "ok", fingerprint } : failed("host_key_missing")
  }
  return failed("host_key_missing")
}
