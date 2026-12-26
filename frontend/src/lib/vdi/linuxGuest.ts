/**
 * What ProxCenter asks of a Linux desktop with GNOME through the QEMU guest
 * agent: the questions of windowsGuest.ts, with the same outcomes (see
 * guestAgent.ts), and one fixed script per function (linuxScripts.ts). What a
 * guest answers is only trustworthy while no user has had the desktop.
 */
import type { AgentTarget } from "@/lib/guestFileRestore/writers/agent"
import { pveFetch } from "@/lib/proxmox/client"

import { RdpTicketData } from "./broker/schemas"
import { act, codeOnly, failed, NO_ANSWER, pending, run, text, type Done, type Outcome, type Pending } from "./guestAgent"
import { CONFIGURE_LINUX_COMMAND, LINUX_IDENTITY_COMMAND, LINUX_STATE_COMMAND } from "./linuxScripts"
import type { WindowsIdentity } from "./windowsGuest"

export type GuestOs = Pending | { status: "ok"; type: "windows" | "linux" | "other" }
/** `missing`: names of `PIECES`, or alone what nothing can be asked without: python3, or guest-exec, the right of the agent to run commands. */
export type LinuxState = Pending | { status: "ready"; system: string } | { status: "missing"; missing: string[] }

const READ_TIMEOUT_MS = 60_000
/** Longer than pveFetch gives by itself, which would count an agent slow to answer as a node that is down. */
const OS_TIMEOUT_MS = 15_000

/** What the template must have, as the script names it. */
const PIECES = ["gnome-shell", "gnome-session", "gnome-remote-desktop", "openssl", "dconf"]
/** The words of `systemctl is-system-running`. */
const SYSTEM_STATES = ["initializing", "starting", "running", "degraded", "maintenance", "stopping", "offline", "unknown"]
const MACHINE_ID = /^[0-9a-f]{32}$/
const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i

/** Which system the guest runs, told by its agent without running anything. */
export async function guestOs(target: AgentTarget, signal: AbortSignal): Promise<GuestOs> {
  let info
  try {
    const path = `/nodes/${encodeURIComponent(target.node)}/qemu/${target.vmid}/agent/get-osinfo`
    info = (await pveFetch<{ result?: Record<string, unknown> } | null>(target.conn, path, { signal }, { timeoutMs: OS_TIMEOUT_MS }))?.result
  } catch (e) {
    if (NO_ANSWER.test(text(e))) return { status: "pending" }
    throw e
  }
  // Proxmox gives an error of the agent as a result here, unlike for a command to run.
  const error = info?.error as { class?: unknown; desc?: unknown } | undefined
  if (error) {
    // A disabled command has the same class. An agent before 2.10 does not know this one.
    const unknown = error.class === "CommandNotFound" && /has not been found/i.test(String(error.desc))
    return { status: "pending", detail: unknown ? "agent_too_old" : "agent_refused" }
  }
  const id = info?.id
  const kernel = info?.["kernel-release"]
  if (!id && !kernel) return { status: "pending", detail: "unreadable_answer" }
  if (id === "mswindows") return { status: "ok", type: "windows" }
  // Linux distributions are many, and a BSD answers the same two fields.
  return { status: "ok", type: typeof id === "string" && id && kernel && !id.endsWith("bsd") ? "linux" : "other" }
}

/** `pending`, with no other text of the guest than a step and a code. */
function look(r: Outcome): Pending {
  return pending(r.kind === "failed" ? { ...r, detail: codeOnly(r.detail) } : r)
}

/** Whether the system has started, then whether it has what a desktop needs. */
export async function linuxState(target: AgentTarget, signal: AbortSignal): Promise<LinuxState> {
  const r = await run(target, LINUX_STATE_COMMAND, signal, READ_TIMEOUT_MS)
  if (r.kind === "refused" && r.notFound) return { status: "missing", missing: ["python3"] }
  // A process that could not start, for lack of memory, is another matter: a later look may differ.
  if (r.kind === "refused" && r.disabled) return { status: "missing", missing: ["guest-exec"] }
  if (r.kind !== "answer") return look(r)
  const { state, system, missing } = r.value
  if (typeof state !== "string" || !SYSTEM_STATES.includes(state) || typeof system !== "string" || !system || !Array.isArray(missing) || missing.some(p => !PIECES.includes(p))) return { status: "pending", detail: "unreadable_answer" }
  // Its first start may still be installing something.
  if (state !== "running" && state !== "degraded") return { status: "pending", detail: `system_${state}` }
  return missing.length ? { status: "missing", missing } : { status: "ready", system }
}

/**
 * Names the computer, gives it an identity and a certificate of its own, and a
 * GNOME session that waits for its user, then restarts it 5 s after the answer.
 */
export async function configureLinux(target: AgentTarget, input: { computerName: string }, signal: AbortSignal): Promise<Done> {
  if (!HOST_NAME.test(input.computerName)) return failed("invalid_computer_name")
  const r = await act(target, CONFIGURE_LINUX_COMMAND, { computerName: input.computerName }, undefined, signal)
  return r.ok === false ? failed(codeOnly(r.detail)) : { ok: true }
}

/**
 * The name in use, the machine id where Windows has its SID, and the certificate
 * the RDP server will serve. Nothing listens before the first user:
 * `rdpListening` says that the desktop has restarted since it was configured.
 */
export async function linuxIdentity(target: AgentTarget, signal: AbortSignal): Promise<WindowsIdentity> {
  const r = await run(target, LINUX_IDENTITY_COMMAND, signal, READ_TIMEOUT_MS)
  if (r.kind !== "answer") return look(r)
  const { computerName, machineId, restarted } = r.value
  const certFingerprint = RdpTicketData.shape.certFingerprint.safeParse(r.value.certFingerprint)
  if (typeof computerName !== "string" || !computerName || typeof machineId !== "string" || !MACHINE_ID.test(machineId) || typeof restarted !== "boolean" || !certFingerprint.success) return { status: "pending", detail: "unreadable_answer" }
  return { status: "ok", computerName, machineSid: machineId, certFingerprint: certFingerprint.data, rdpListening: restarted }
}

/** The system of a prepared desktop, from what was stored as its `machineSid`. */
export function desktopSystem(machineSid: string | null): "windows" | "linux" | null {
  if (!machineSid) return null
  if (/^S-1(-\d+)+$/.test(machineSid)) return "windows"
  return MACHINE_ID.test(machineSid) ? "linux" : null
}
