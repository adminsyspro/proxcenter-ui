/**
 * What ProxCenter asks of a Linux desktop with GNOME through the QEMU guest
 * agent: the questions of windowsGuest.ts, with the same outcomes (see
 * guestAgent.ts), and one fixed script per function (linuxScripts.ts). What a
 * guest answers is only trustworthy while no user has had the desktop.
 */
import type { AgentTarget } from "@/lib/guestFileRestore/writers/agent"
import { pveFetch } from "@/lib/proxmox/client"

import { RdpTicketData } from "./broker/schemas"
import { act, AGENT_SILENT, codeOnly, failed, NO_ANSWER, pending, run, text, type Done, type Outcome, type Pending } from "./guestAgent"
import { CONFIGURE_LINUX_COMMAND, LINUX_ACCOUNT_COMMAND, LINUX_IDENTITY_COMMAND, LINUX_SOURCE_COMMAND, LINUX_STATE_COMMAND } from "./linuxScripts"
import { LINUX_SEAL_STATE_COMMAND, LINUX_SEAL_WORDS, START_LINUX_SEAL_COMMAND } from "./linuxSealScripts"
import type { SealState } from "./templateBuildGuest"
import type { WindowsIdentity } from "./windowsGuest"

export type GuestOs = Pending | { status: "ok"; type: "windows" | "linux" | "other"; name?: string }
/** `missing`: names of `PIECES`, or alone what nothing can be asked without: python3, or guest-exec, the right of the agent to run commands. */
export type LinuxState = Pending | { status: "ready"; system: string } | { status: "missing"; missing: string[] }
/** `detail`: of `build_linux_incomplete`, what is missing, in the words of `LinuxState`. */
export type LinuxSource = Pending | { status: "ready" } | { status: "refused"; code: LinuxRefusal; detail?: string }
export type LinuxRefusal = (typeof REFUSALS)[number]

const READ_TIMEOUT_MS = 60_000
/** Longer than pveFetch gives by itself, which would count an agent slow to answer as a node that is down. */
const OS_TIMEOUT_MS = 15_000

/** What the template must have, as the script names it. */
const PIECES = ["gnome-shell", "gnome-session", "gnome-remote-desktop", "openssl", "dconf"]
/** Why no template can be made of a copy, as the script says it. */
const REFUSALS = ["build_linux_unsupported", "build_disk_encrypted", "build_used_desktop", "build_domain_joined", "build_linux_incomplete", "build_fixed_network"] as const
/** The words of `systemctl is-system-running`. */
const SYSTEM_STATES = ["initializing", "starting", "running", "degraded", "maintenance", "stopping", "offline", "unknown"]
const MACHINE_ID = /^[0-9a-f]{32}$/
const ACCOUNT_NAME = /^[a-z][a-z0-9-]{0,30}$/
/** What a terminal gives as it is. */
const PASSWORD = /^[\x21-\x7e]+$/
const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i

/** "Debian 13": as people call it, nothing when the guest says anything else than a name and a number. */
function distribution(name: unknown, version: unknown): string | undefined {
  const said = [name, version].filter(v => typeof v === "string").join(" ").replace(" GNU/Linux", "").trim()
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/.test(said) ? said : undefined
}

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
  if (typeof id !== "string" || !id || !kernel || id.endsWith("bsd")) return { status: "ok", type: "other" }
  const name = distribution(info?.name, info?.["version-id"])
  return { status: "ok", type: "linux", ...(name && { name }) }
}

/** `pending`, with no other text of the guest than a step and a code. */
function look(r: Outcome): Pending {
  return pending(r.kind === "failed" ? { ...r, detail: codeOnly(r.detail) } : r)
}

/** What nothing can be asked without, when the agent says that it is not there. */
function lacking(r: Outcome): "python3" | "guest-exec" | null {
  if (r.kind !== "refused") return null
  // A process that could not start, for lack of memory, is another matter: a later look may differ.
  return r.notFound ? "python3" : r.disabled ? "guest-exec" : null
}

const isSystemState = (state: unknown): state is string => typeof state === "string" && SYSTEM_STATES.includes(state)
const arePieces = (missing: unknown): missing is string[] => Array.isArray(missing) && missing.every(p => PIECES.includes(p))
/** Its first start may still be installing something. */
const hasStarted = (state: string) => state === "running" || state === "degraded"

/** Whether the system has started, then whether it has what a desktop needs. */
export async function linuxState(target: AgentTarget, signal: AbortSignal): Promise<LinuxState> {
  const r = await run(target, LINUX_STATE_COMMAND, signal, READ_TIMEOUT_MS)
  const lacks = lacking(r)
  if (lacks) return { status: "missing", missing: [lacks] }
  if (r.kind !== "answer") return look(r)
  const { state, system, missing } = r.value
  if (!isSystemState(state) || typeof system !== "string" || !system || !arePieces(missing)) return { status: "pending", detail: "unreadable_answer" }
  if (!hasStarted(state)) return { status: "pending", detail: `system_${state}` }
  return missing.length ? { status: "missing", missing } : { status: "ready", system }
}

/**
 * Whether a template can be made of this copy, once its system has started.
 * `cloudDrive`: it has a drive for cloud-init, which gives each clone its network.
 */
export async function linuxSource(target: AgentTarget, input: { cloudDrive: boolean }, signal: AbortSignal): Promise<LinuxSource> {
  const r = await run(target, LINUX_SOURCE_COMMAND, signal, READ_TIMEOUT_MS, { cloudDrive: input.cloudDrive })
  const lacks = lacking(r)
  if (lacks) return { status: "refused", code: "build_linux_incomplete", detail: lacks }
  if (r.kind !== "answer") return look(r)
  const { state, refusal, missing } = r.value
  const code = REFUSALS.find(c => c === refusal)
  // Each piece once: the detail is no longer than the list.
  const told = isSystemState(state) && (code || refusal === null) && arePieces(missing) && new Set(missing).size === missing.length
  if (!told || (code === "build_linux_incomplete" && !missing.length) || (!code && missing.length)) return { status: "pending", detail: "unreadable_answer" }
  // No start will make another system of it.
  if (code === "build_linux_unsupported") return { status: "refused", code }
  if (!hasStarted(state)) return { status: "pending", detail: `system_${state}` }
  if (!code) return { status: "ready" }
  return code === "build_linux_incomplete" ? { status: "refused", code, detail: missing.join(", ") } : { status: "refused", code }
}

/**
 * Starts to take out of a copy what its clones must not share, which goes on
 * after the answer: see `linuxSealState`. One that is at work, or has ended
 * well, already answers yes. The copy loses its sessions and its network.
 */
export async function startLinuxSeal(target: AgentTarget, input: { cloudDrive: boolean }, signal: AbortSignal): Promise<Done> {
  const r = await act(target, START_LINUX_SEAL_COMMAND, { cloudDrive: input.cloudDrive }, undefined, signal)
  return r.ok === false ? failed(codeOnly(r.detail)) : { ok: true }
}

/**
 * How the cleaning of `startLinuxSeal` stands. `sealed`: it ended well, and
 * nothing is left at this moment. `failed`: the words of what is left, or the
 * step that failed. Pending while it works, and `not_started` before it was
 * asked for and after a restart of the copy, which only a new `startLinuxSeal`
 * gets out of.
 */
export async function linuxSealState(target: AgentTarget, signal: AbortSignal): Promise<SealState> {
  const r = await run(target, LINUX_SEAL_STATE_COMMAND, signal, READ_TIMEOUT_MS)
  if (r.kind !== "answer") return look(r)
  const { state, left, detail, unlinked } = r.value
  const known = Array.isArray(left) && left.every(w => LINUX_SEAL_WORDS.includes(w)) && new Set(left).size === left.length
  if (known && typeof detail === "string") {
    if (state === "failed") return { status: "failed", detail: left.length ? left.join(", ") : codeOnly(detail) }
    if (!left.length && !detail) {
      if (state === "sealed") {
        // Not a failure: a disk can never be proven to have lost what was erased.
        if (unlinked === true) console.warn(`[vdi-reconciler] VMID ${target.vmid} (connection ${target.conn.id}) cleaned, but some of what was erased could not be written over: its bytes may still be on the disk of the template`)
        return { status: "sealed" }
      }
      if (state === "running") return { status: "pending" }
      if (state === "inactive") return { status: "pending", detail: "not_started" }
    }
  }
  return { status: "pending", detail: "unreadable_answer" }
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
 * the RDP server serves, from the next opening on when it was replaced since the
 * last one: that is when `ensureLinuxAccount` copies it for GNOME. Nothing
 * listens before the first user: `rdpListening` says that the desktop has
 * restarted since it was configured.
 */
export async function linuxIdentity(target: AgentTarget, signal: AbortSignal): Promise<WindowsIdentity> {
  const r = await run(target, LINUX_IDENTITY_COMMAND, signal, READ_TIMEOUT_MS)
  if (r.kind !== "answer") return look(r)
  const { computerName, machineId, restarted } = r.value
  const certFingerprint = RdpTicketData.shape.certFingerprint.safeParse(r.value.certFingerprint)
  if (typeof computerName !== "string" || !computerName || typeof machineId !== "string" || !MACHINE_ID.test(machineId) || typeof restarted !== "boolean" || !certFingerprint.success) return { status: "pending", detail: "unreadable_answer" }
  return { status: "ok", computerName, machineSid: machineId, certFingerprint: certFingerprint.data, rdpListening: restarted }
}

/**
 * The local account that carries `marker`, made under the first free of `names`
 * when there is none, and its GNOME session, shared over RDP with this
 * `password`. Without `start`, a session that its user closed stays closed:
 * `signedOut`. Else the desktop listens once this has answered, or `AGENT_SILENT`
 * says to ask again, with `why` when the script said it. Whether the password must be set is seen in the desktop.
 * The name is the guest's word: only one of `names`, or `storedName`, is taken.
 */
export async function ensureLinuxAccount(
  target: AgentTarget,
  input: { marker: string; names: string[]; fullName: string; password: string; storedName: string | null; start: boolean },
  signal: AbortSignal,
): Promise<{ ok: true; name: string; signedOut: boolean } | { ok: false; detail: string; why?: string }> {
  const { marker, names, fullName, password, storedName, start } = input
  if (!marker.trim() || names.length === 0 || names.some(n => !ACCOUNT_NAME.test(n)) || !PASSWORD.test(password)) return failed("invalid_input")
  const r = await act(target, LINUX_ACCOUNT_COMMAND, { marker, names, fullName, password, start }, password, signal)
  // Not ready yet, or a command that did not end in time: all of it can be run again.
  if (r.ok === false && /^wait: |: TimeoutExpired /.test(r.detail)) return { ...failed(AGENT_SILENT), why: codeOnly(r.detail) }
  if (r.ok === false) return failed(codeOnly(r.detail))
  const { name: said, signedOut } = r.value
  if (typeof said !== "string" || typeof signedOut !== "boolean" || (signedOut && start)) return failed("unreadable_answer")
  const name = [storedName, ...names].find(n => n === said)
  // Named after ours, to rename it to: the guest's may be anything.
  if (!name) return failed(`unexpected_name: ${storedName ?? names[0]} expected`)
  return { ok: true, name, signedOut }
}

/** The system of a prepared desktop, from what was stored as its `machineSid`. */
export function desktopSystem(machineSid: string | null): "windows" | "linux" | null {
  if (!machineSid) return null
  if (/^S-1(-\d+)+$/.test(machineSid)) return "windows"
  return MACHINE_ID.test(machineSid) ? "linux" : null
}
