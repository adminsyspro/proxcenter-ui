import { executeSSH } from "@/lib/ssh/exec"
import { extractHostname, isPrivateIp } from "@/lib/net/ip"
import { formatSshEndpoint, sshTargetHost, type SshTarget } from "@/lib/ssh/node-endpoint-core"
import { SHORT_HOSTNAME_COMMAND } from "@/lib/ssh/nodeCommands"

// Flat result shape rather than a discriminated union: this project compiles
// with strictNullChecks off, where narrowing a boolean-discriminant union via
// `if (!check.ok)` does not apply. `status`/`error` are set only when ok=false.
export type TargetCheck = { ok: boolean; status?: number; error?: string }

// The node did not answer at all: a connection that timed out, was refused or
// had no route. Only then can a private address be the cause; a node that
// answered and refused the login, the key or the command did not need a NAT
// override, and its own reason is the message.
const NO_ANSWER = [
  'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN',
  'timed out while waiting for handshake', 'ssh connection timeout', 'i/o timeout',
  'no route to host', 'network is unreachable', 'connection refused',
].map((marker) => marker.toLowerCase())

const nodeDidNotAnswer = (reason: string) => {
  const text = reason.toLowerCase()
  return NO_ANSWER.some((marker) => text.includes(marker))
}

/**
 * Build a user-facing error for a failed SSH call to a node. When the node did
 * not answer and the target is a private IP, point the operator at the
 * per-node SSH address override, with the reason; otherwise the reason itself
 * (ui#1559: it was dropped, every failure on a private address read as NAT).
 */
export function sshTargetError(node: string, target: SshTarget, reason?: string): string {
  const nodeIp = formatSshEndpoint(target)
  const cause = reason?.trim()
  if ((!cause || nodeDidNotAnswer(cause)) && isPrivateIp(sshTargetHost(target))) {
    const why = cause ? ` (${cause})` : ''
    return `Could not reach node '${node}' at ${nodeIp} over SSH${why}. That looks like a private address, not reachable from ProxCenter (e.g. the node is behind NAT). Set an SSH address override for this node to the address you reach it on.`
  }
  return cause || `Failed to reach node '${node}' at ${nodeIp} over SSH.`
}

/**
 * Reachability + identity check before a destructive SSH op on a node.
 *
 * The hostname-identity check only runs when resolution substituted the
 * connection host (i.e. `nodeIp` equals the connection address). For direct
 * node-IP resolutions the function returns ok without probing, so existing
 * cluster/LAN behavior is unchanged.
 */
export async function verifyNodeTarget(
  connId: string,
  conn: { host?: string; baseUrl?: string },
  node: string,
  target: SshTarget,
): Promise<TargetCheck> {
  const connHost = extractHostname(conn.host || conn.baseUrl || "")
  const resolvedViaConnHost = !!connHost && sshTargetHost(target) === connHost
  if (!resolvedViaConnHost) return { ok: true }

  // Only reads: the identity of a cluster outside the license can still be checked.
  const probe = await executeSSH(connId, target, SHORT_HOSTNAME_COMMAND, undefined, { op: "connection.test", readOnly: true, asAccount: true })
  if (!probe.success) {
    return { ok: false, status: 502, error: sshTargetError(node, target, probe.error) }
  }
  const nodeIp = formatSshEndpoint(target)

  // Compare short hostname labels on both sides: `hostname -s` is short, but a
  // misconfigured host can still emit an FQDN, and the Proxmox node name may be
  // an FQDN too. Shortening both can only prevent a false mismatch, never cause
  // a false match.
  const remote = (probe.output || "").trim().toLowerCase().split(".")[0]
  const want = node.split(".")[0].toLowerCase()

  // Fail-closed: an empty/unreadable remote hostname means we cannot confirm the
  // target is the requested node. On this substituted-connection-host path that
  // is exactly the ambiguity we must not run a destructive op through.
  if (!remote) {
    return {
      ok: false,
      status: 409,
      error: `Refusing the operation: could not read a hostname from the address resolved for node '${node}' (${nodeIp}), so its identity cannot be confirmed. Set a per-node SSH address override to the correct host.`,
    }
  }
  if (remote !== want) {
    return {
      ok: false,
      status: 409,
      error: `Refusing the operation: the address resolved for node '${node}' (${nodeIp}) reports hostname '${remote}'. This does not look like that node. Set a per-node SSH address override to the correct host.`,
    }
  }
  return { ok: true }
}
