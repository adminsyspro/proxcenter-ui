/**
 * What ProxCenter asks of a Windows desktop or template through the QEMU guest
 * agent (roadmap#285): one fixed script per function (windowsScripts.ts), no
 * state here. What a guest answers is only trustworthy while no user has had
 * the desktop.
 *
 * Three outcomes everywhere. The agent is silent (booting, busy, restarting, or
 * its answer was lost): `pending`, or `AGENT_SILENT` from a function that
 * changes something, which may then have done it: all of them can be run again.
 * The guest answered no, or nonsense: a failure. Proxmox did not answer: throws.
 */
import type { AgentTarget } from "@/lib/guestFileRestore/writers/agent"
import { pveFetch } from "@/lib/proxmox/client"

import { isAppAlias, isAppIdentity, isAppName, isProgramArgs, isProgramPath } from "./appFields"
import { dnsName, RdpTicketData } from "./broker/schemas"
import { act, AGENT_SILENT, asciiJson, codeOnly, failed, NO_ANSWER, pending, REFUSED, run, text, UNFINISHED, type Done, type Pending } from "./guestAgent"
import { windowsDelays, type AppsSignOut } from "./poolRules"
import {
  ACCOUNT_NAME_MAX, ALLOW_DOMAIN_USER_COMMAND, CHANGE_SERVER_MEMBERS_COMMAND, CLOSE_SERVER_SESSION_COMMAND, CONFIGURE_RDP_COMMAND, ENSURE_ACCOUNT_COMMAND, ICON_BYTES_MAX, JOIN_DOMAIN_COMMAND, LOCK_WORDS,
  MENU_ICONS_MAX, MENU_PROGRAMS_MAX, PREPARE_APPS_SERVER_COMMAND, PUBLISH_APPS_COMMAND, READ_DOMAIN_COMMAND, READ_IDENTITY_COMMAND, READ_PROGRAMS_COMMAND, READ_SERVER_COMMAND, READ_START_MENU_COMMAND, RENEW_MACHINE_PASSWORD_COMMAND, SERVER_OCCUPIED_COMMAND, SERVER_SESSIONS_MAX, SERVER_SETTING_NAMES, SIGN_OUT_CUT_SESSIONS_COMMAND, START_SYSPREP_COMMAND, SYSPREP_STATE_COMMAND, WARN_SERVER_SESSIONS_COMMAND, WINDOWS_STATE_COMMAND,
} from "./windowsScripts"

export { AGENT_SILENT, type Done, type Pending } from "./guestAgent"
export type WindowsState =
  | Pending
  | { status: "ready"; edition: string; build: number; domainJoined: boolean; bitlocker: boolean }
  | { status: "not_windows" }
export type WindowsIdentity =
  | Pending
  | { status: "ok"; computerName: string; machineSid: string; certFingerprint: string; rdpListening: boolean }
/** `domain`: the DNS name of the domain it is a member of. `channel`: that domain knows it. */
export type WindowsDomain = Pending | { status: "ok"; computerName: string; joined: boolean; domain: string; channel: boolean }
/** A person signed in to an applications server. `account`: `NETBIOS\name`. `connected`: false once their connection was cut or closed. */
export interface ServerSession { id: number; sid: string; account: string; connected: boolean }
/**
 * `trialDays`: what is left of the 120 days without a licence server, null when Windows does not say.
 * `overridden`: the settings of `prepareAppsServer` whose value is not ours, most likely the domain's.
 * `welcomeMessage`: Windows shows one before each sign-in, and waits for a key.
 */
export interface ServerInfo { sessions: ServerSession[]; trialDays: number | null; roleInService: boolean; overridden: string[]; welcomeMessage: boolean }
/** An entry of the Start menu. `identity`: its System.AppUserModel.ID, by which its windows go. `icon`: a PNG in base64, as the guest made it. */
export interface StartMenuProgram { name: string; path: string; args: string | null; identity: string | null; icon: string | null }
export interface ProgramSeen { exists: boolean; icon: string | null }
export type SysprepState = Pending | { status: "sealed" } | { status: "failed"; detail: string }

/** PowerShell alone takes several seconds to start in a Windows that has just booted. */
const READ_TIMEOUT_MS = 60_000
const LOG_CHARS = 2048

const MACHINE_SID = /^S-1-5-21(-\d+){3}$/
const COMPUTER_NAME = /^(?!\d+$)[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$/i

/** Whether Windows has finished its setup, and what it is. `build` tells Server 2016 from 2019, which `edition` does not. */
export async function windowsState(target: AgentTarget, signal: AbortSignal): Promise<WindowsState> {
  const r = await run(target, WINDOWS_STATE_COMMAND, signal, READ_TIMEOUT_MS)
  if (r.kind === "refused") return (await isAnotherSystem(target, signal)) ? { status: "not_windows" } : pending(r)
  if (r.kind !== "answer" || r.value.ready !== true) return pending(r)
  const { edition, build, domainJoined, bitlocker } = r.value
  if (typeof edition !== "string" || !edition || typeof build !== "number" || typeof domainJoined !== "boolean" || typeof bitlocker !== "boolean") return { status: "pending", detail: "unreadable_answer" }
  return { status: "ready", edition, build, domainJoined, bitlocker }
}

/** The agent says which system it runs on in one word, whatever the language of its error messages. */
async function isAnotherSystem(target: AgentTarget, signal: AbortSignal): Promise<boolean> {
  try {
    const path = `/nodes/${encodeURIComponent(target.node)}/qemu/${target.vmid}/agent/get-osinfo`
    const info = await pveFetch<{ result?: { id?: string } } | null>(target.conn, path, { signal })
    const id = info?.result?.id
    return !!id && id !== "mswindows"
  } catch (e) {
    if (NO_ANSWER.test(text(e)) || REFUSED.test(text(e)) || /has been disabled/i.test(text(e))) return false
    throw e
  }
}

/** Said in a log: the words of the script only. */
const RDP_WARNING = new RegExp(`^(?:old_key_not_deleted(?: ${LOCK_WORDS})?|${LOCK_WORDS})$`)

/**
 * Names the computer, turns Remote Desktop on with a certificate of its own,
 * then restarts Windows 5 s after the answer. `warning`: done all the same.
 * `managedAccount`: its user signs in with an account of `ensureAccount`, whose
 * password they do not know. Windows must not lock then.
 */
export async function configureRdp(target: AgentTarget, input: { computerName: string; managedAccount: boolean }, signal: AbortSignal): Promise<{ ok: true; warning?: string } | { ok: false; detail: string }> {
  if (!COMPUTER_NAME.test(input.computerName)) return failed("invalid_computer_name")
  const r = await act(target, CONFIGURE_RDP_COMMAND, { computerName: input.computerName, managedAccount: input.managedAccount }, undefined, signal)
  if (r.ok === false) return r
  const { warning } = r.value
  if (typeof warning !== "string") return { ok: true }
  return { ok: true, warning: RDP_WARNING.test(warning) ? warning : "unknown_warning" }
}

/**
 * The name in use (Windows writes it in capitals), the machine SID, and the
 * certificate the RDP listener serves. Pending, with the reason, while nothing
 * listens or while that certificate is not the one bound to it.
 */
export async function readIdentity(target: AgentTarget, signal: AbortSignal): Promise<WindowsIdentity> {
  const r = await run(target, READ_IDENTITY_COMMAND, signal, READ_TIMEOUT_MS)
  if (r.kind !== "answer") return pending(r)
  const { computerName, machineSid, rdpListening } = r.value
  const certFingerprint = RdpTicketData.shape.certFingerprint.safeParse(r.value.certFingerprint)
  if (typeof computerName !== "string" || !computerName || typeof machineSid !== "string" || !MACHINE_SID.test(machineSid) || typeof rdpListening !== "boolean" || !certFingerprint.success) return { status: "pending", detail: "unreadable_answer" }
  return { status: "ok", computerName, machineSid, certFingerprint: certFingerprint.data, rdpListening }
}

const isDnsName = (name: string) => dnsName().safeParse(name).success

/**
 * Pending, without a detail, also while a join is at work or waits for its restart.
 * The secure channel is looked at with `controller`, or with the one Windows has.
 */
export async function readDomain(target: AgentTarget, controller: string | null, signal: AbortSignal): Promise<WindowsDomain> {
  if (controller !== null && !isDnsName(controller)) return { status: "pending", detail: "invalid_input" }
  const r = await run(target, READ_DOMAIN_COMMAND, signal, READ_TIMEOUT_MS, { controller: controller ?? "" })
  if (r.kind === "failed") return UNFINISHED.test(r.detail) ? { status: "pending" } : { status: "pending", detail: codeOnly(r.detail) }
  if (r.kind !== "answer") return pending(r)
  const { computerName, joined, domain, channel } = r.value
  if (typeof computerName !== "string" || !computerName || typeof joined !== "boolean" || typeof domain !== "string" || !domain || typeof channel !== "boolean") return { status: "pending", detail: "unreadable_answer" }
  return { status: "ok", computerName, joined, domain, channel }
}

/**
 * Joins `domain` at `controller`, which holds the computer under its name with this
 * one-time `password`, then restarts Windows 5 s after the answer. It restarts too
 * after a join that did not end in time, whose detail is a TimeoutException.
 */
export async function joinDomain(target: AgentTarget, input: { domain: string; controller: string; password: string }, signal: AbortSignal): Promise<Done> {
  const { domain, controller, password } = input
  if (!isDnsName(domain) || !isDnsName(controller) || !password) return failed("invalid_input")
  const r = await act(target, JOIN_DOMAIN_COMMAND, { domain, controller, password }, password, signal)
  return r.ok === false ? failed(codeOnly(r.detail)) : { ok: true }
}

/**
 * Has the machine change its password in `domain`, then checks that they still
 * know each other: at `controller`, or at the one Windows picks. Can be done twice.
 */
export async function renewMachinePassword(target: AgentTarget, input: { domain: string; controller: string | null }, signal: AbortSignal): Promise<Done> {
  const { domain, controller } = input
  if (!isDnsName(domain) || (controller !== null && !isDnsName(controller))) return failed("invalid_input")
  const r = await act(target, RENEW_MACHINE_PASSWORD_COMMAND, { domain, controller: controller ?? "" }, undefined, signal)
  return r.ok === false ? failed(codeOnly(r.detail)) : { ok: true }
}

/**
 * The local account whose description is `marker`, created under the first free
 * of `names` when there is none. An account that is not marked is never touched.
 * Without `resetPassword`, a password that is no longer the account's is put
 * back, with the warning `password_reset`; one that is right is left alone.
 * Windows no longer locks for that account; `lock` says what may still do it.
 * The name is the guest's word, and ends up in the session of the user: only one
 * of `names`, or `storedName`, the one this account had, is taken.
 */
export async function ensureAccount(
  target: AgentTarget,
  input: { marker: string; names: string[]; fullName: string; password: string; resetPassword: boolean; storedName: string | null },
  signal: AbortSignal,
): Promise<{ ok: true; name: string; warning?: string; lock?: string } | { ok: false; detail: string }> {
  const { marker, names, fullName, password, resetPassword, storedName } = input
  if (!marker.trim() || names.length === 0 || names.some(n => !n.trim()) || !password) return failed("invalid_input")
  const r = await act(target, ENSURE_ACCOUNT_COMMAND, { marker, names, fullName, password, resetPassword }, password, signal)
  if (r.ok === false) return r
  const { name: said, warning, lock } = r.value
  if (typeof said !== "string" || !said) return failed("unreadable_answer")
  // Windows does not tell capitals apart: our spelling is kept.
  const name = [storedName, ...names].find(n => n && n.length <= ACCOUNT_NAME_MAX && n.toLowerCase() === said.toLowerCase())
  // Named after ours, to rename it to: the guest's may be anything.
  if (!name) return failed(`unexpected_name: ${storedName ?? names[0]} expected`)
  return { ok: true, name, ...(typeof warning === "string" && { warning }), ...(typeof lock === "string" && { lock }) }
}

/** An account of a domain: never a group of Windows itself, which would let others in. */
const DOMAIN_ACCOUNT_SID = /^S-1-5-21(-\d{1,10}){4}$/
/** The `detail` of a desktop that has a local account of the same name. */
export const LOCAL_TWIN = "local_twin"
/** The `detail` of a desktop that does not reach its domain, or that the domain no longer knows; the status of Windows follows. */
export const CHANNEL_DOWN = /^channel: /
/** A Windows that has just started, or a controller it waits for: to ask again. */
const STARTING = /^(?:(?:domain|members): TimeoutException|channel: starting) /

/**
 * How an account stands among the Remote Desktop users: `absent`, `there` already,
 * `added` by this call, or `hidden`: Windows had it already, but did not give its
 * SID among those of the group. Only `absent` may not open the desktop.
 */
const GROUP_MEMBER = ["absent", "there", "added", "hidden"] as const
export type GroupMember = (typeof GROUP_MEMBER)[number]

/**
 * How the domain account `sid`, named `accountName`, stands: refused on a desktop
 * that is not in `domain`, with `LOCAL_TWIN`, and with a detail of `CHANNEL_DOWN`. One that is absent is only let in
 * when `claimed`, recorded by the caller as added by ProxCenter. `previousSid`, the
 * one recorded before, is put out.
 */
export async function allowDomainUser(
  target: AgentTarget,
  input: { domain: string; sid: string; accountName: string; previousSid: string | null; claimed: boolean },
  signal: AbortSignal,
): Promise<{ ok: true; member: GroupMember } | { ok: false; detail: string }> {
  const { domain, sid, accountName, previousSid, claimed } = input
  if (!isDnsName(domain) || !DOMAIN_ACCOUNT_SID.test(sid) || !accountName.trim()) return failed("invalid_input")
  if (previousSid !== null && (previousSid === sid || !DOMAIN_ACCOUNT_SID.test(previousSid))) return failed("invalid_input")
  const r = await act(target, ALLOW_DOMAIN_USER_COMMAND, { domain, sid, accountName, previousSid: previousSid ?? "", claimed }, undefined, signal)
  if (r.ok === false) {
    if (/^account: local_twin /.test(r.detail)) return failed(LOCAL_TWIN)
    return failed(STARTING.test(r.detail) ? AGENT_SILENT : codeOnly(r.detail))
  }
  const member = GROUP_MEMBER.find(m => m === r.value.member)
  if (!member || (member !== "there" && claimed === (member === "absent"))) return failed("unreadable_answer")
  return { ok: true, member }
}

/** The most accounts, or applications, one call takes. */
export const CALL_MAX = 50
const SERVER_MEMBER = ["there", "added", "ours", "local_twin", "refused"] as const
export type ServerMember = (typeof SERVER_MEMBER)[number]

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)

/**
 * Lets the domain accounts of `add` open a session on an applications server, and puts
 * those of `remove` out. An account with a local twin is not let in, and the others are.
 * Windows remembers whom ProxCenter added. Already in: `ours` if it was one of them, by an
 * earlier call whose answer may have been lost, `there` if an administrator let it in.
 * Only one of ours is ever put out: for another, `remove` does nothing, without a word.
 *
 * `removed`: those that left by this call. `refused`: a code for each account, of either list, that Windows would not let in or put
 * out; the others are done all the same. Fails, with the details of `allowDomainUser`, for
 * what is common to all: the domain, its channel, the members, the lock.
 */
export async function changeServerMembers(
  target: AgentTarget,
  input: { domain: string; add: { sid: string; accountName: string }[]; remove: string[] },
  signal: AbortSignal,
): Promise<{ ok: true; members: Record<string, ServerMember>; removed: string[]; refused: Record<string, string> } | { ok: false; detail: string }> {
  const { domain, remove } = input
  const add = input.add.map(({ sid, accountName }) => ({ sid, accountName }))
  const sids = [...add.map(a => a.sid), ...remove]
  if (!isDnsName(domain) || add.length > CALL_MAX || remove.length > CALL_MAX) return failed("invalid_input")
  // An account asked for twice, or both ways: nobody could say how it ends.
  if (!sids.every(sid => DOMAIN_ACCOUNT_SID.test(sid)) || new Set(sids).size !== sids.length || !add.every(a => a.accountName.trim())) return failed("invalid_input")
  const r = await act(target, CHANGE_SERVER_MEMBERS_COMMAND, { domain, add, remove }, undefined, signal)
  if (r.ok === false) return failed(STARTING.test(r.detail) ? AGENT_SILENT : codeOnly(r.detail))
  const { members: said, removed, refused: codes } = r.value
  if (!isRecord(said) || !isRecord(codes) || Object.keys(said).length !== add.length) return failed("unreadable_answer")
  const refused: Record<string, string> = {}
  for (const [sid, code] of Object.entries(codes)) {
    if (!sids.includes(sid) || typeof code !== "string") return failed("unreadable_answer")
    refused[sid] = codeOnly(code)
  }
  const members: Record<string, ServerMember> = {}
  for (const { sid } of add) {
    const member = SERVER_MEMBER.find(m => m === said[sid])
    if (!member || (member === "refused") !== (sid in refused)) return failed("unreadable_answer")
    members[sid] = member
  }
  if (!Array.isArray(removed) || !removed.every(sid => remove.includes(sid) && !(sid in refused))) return failed("unreadable_answer")
  return { ok: true, members, removed, refused }
}

/** Starts sysprep, which leaves Windows on when it is done: see `sysprepState`. */
export async function startSysprep(target: AgentTarget, input: { adminPassword: string }, signal: AbortSignal): Promise<Done> {
  if (!input.adminPassword) return failed("invalid_input")
  const r = await act(target, START_SYSPREP_COMMAND, { adminPassword: input.adminPassword }, input.adminPassword, signal)
  return r.ok ? { ok: true } : r
}

/**
 * How the sysprep of `startSysprep` stands. `sealed` is Windows' own word, once
 * sysprep has ended: the VM can be shut down, and must not be started again
 * before it is copied. `failed` has the end of sysprep's error log. Pending
 * without an answer, and after a restart of Windows, which only a new
 * `startSysprep` gets out of.
 */
export async function sysprepState(target: AgentTarget, signal: AbortSignal): Promise<SysprepState> {
  const r = await run(target, SYSPREP_STATE_COMMAND, signal, READ_TIMEOUT_MS)
  if (r.kind !== "answer" || r.value.state === "pending") return pending(r)
  const { state, log } = r.value
  if (state === "sealed") return { status: "sealed" }
  if (state !== "failed" || typeof log !== "string") return { status: "pending", detail: "unreadable_answer" }
  return { status: "failed", detail: log.slice(-LOG_CHARS) || "Sysprep stopped without an error in its log" }
}

/** What a pool decides for its servers. */
type ServerSettings = AppsSignOut & { licenseServer: string | null }

const SERVER_STATE = ["installing", "restarting", "ready"] as const
/** Windows is too busy, or started too recently, to say how it stands: to ask again. A step `install` is the word of an installation that has ended. */
const SERVER_BUSY = /^(?:(?:installer|service): |launch: TimeoutException |(?:launch|role): starting )/

/**
 * Makes a server of a domain a session host, for people to share. To be run again
 * until `ready`: the role takes minutes to install (`installing`), then Windows
 * restarts 5 s after the answer (`restarting`). Its settings are written each time it
 * is ready. A failure is said once: the next call starts afresh.
 *
 * On a server already in use, look at `roleInService` of `readServer` first, and do not
 * call this without it: the role would be installed, and Windows restarted under the
 * people who are on it.
 */
export async function prepareAppsServer(target: AgentTarget, input: ServerSettings, signal: AbortSignal): Promise<{ ok: true; state: (typeof SERVER_STATE)[number] } | { ok: false; detail: string }> {
  const { licenseServer } = input
  if (licenseServer !== null && !isDnsName(licenseServer)) return failed("invalid_input")
  const r = await act(target, PREPARE_APPS_SERVER_COMMAND, { licenseServer: licenseServer ?? "", ...windowsDelays(input) }, undefined, signal)
  if (r.ok === false) return failed(SERVER_BUSY.test(r.detail) ? AGENT_SILENT : codeOnly(r.detail))
  const state = SERVER_STATE.find(s => s === r.value.state)
  return state ? { ok: true, state } : failed("unreadable_answer")
}

/** Of any account: of the domain, of the machine or of Windows itself. */
export const SID = /^S-1-\d{1,15}(-\d{1,10}){1,15}$/
/** Two bounded names, without anything that does not show. */
const SESSION_ACCOUNT = /^[^\\\p{C}]{1,64}\\[^\\\p{C}]{1,64}$/u
const MAX_INT32 = 2 ** 31 - 1
/** Session 0 is Windows itself. */
const isSessionId = (id: unknown): id is number => Number.isInteger(id) && (id as number) > 0 && (id as number) <= MAX_INT32

/** Null for one that is not a person's session: the whole answer is then refused, or that person would silently be missing. */
function serverSession(value: unknown): ServerSession | null {
  const { id, sid, account, connected } = (value ?? {}) as Record<string, unknown>
  if (!isSessionId(id) || typeof sid !== "string" || !SID.test(sid) || typeof account !== "string" || !SESSION_ACCOUNT.test(account) || typeof connected !== "boolean") return null
  return { id, sid, account, connected }
}

/**
 * Who is signed in to an applications server, and how it stands beside the settings `prepareAppsServer`
 * gave it with the same `input`. `cutForMs`: for how long the oldest cut session has been so, null when none is.
 */
export async function readServer(target: AgentTarget, input: ServerSettings, signal: AbortSignal): Promise<Pending | { status: "ok"; info: ServerInfo; cutForMs: number | null }> {
  const { licenseServer } = input
  if (licenseServer !== null && !isDnsName(licenseServer)) return { status: "pending", detail: "invalid_input" }
  const r = await run(target, READ_SERVER_COMMAND, signal, READ_TIMEOUT_MS, { licenseServer: licenseServer ?? "", ...windowsDelays(input) })
  if (r.kind === "failed") return { status: "pending", detail: codeOnly(r.detail) }
  if (r.kind !== "answer") return pending(r)
  const unreadable: Pending = { status: "pending", detail: "unreadable_answer" }
  const { sessions: said, cutForMs, trialDays, roleInService, overridden, welcomeMessage } = r.value
  if (!Array.isArray(said) || said.length > SERVER_SESSIONS_MAX || !Array.isArray(overridden) || !overridden.every(n => SERVER_SETTING_NAMES.includes(n))) return unreadable
  if (trialDays !== null && !(Number.isInteger(trialDays) && (trialDays as number) >= 0 && (trialDays as number) <= 1000)) return unreadable
  if (typeof roleInService !== "boolean" || typeof welcomeMessage !== "boolean" || typeof cutForMs !== "number") return unreadable
  const sessions = said.map(serverSession).filter(s => s !== null)
  if (sessions.length !== said.length) return unreadable
  return { status: "ok", info: { sessions, trialDays: trialDays as number | null, roleInService, overridden: SERVER_SETTING_NAMES.filter(n => overridden.includes(n)), welcomeMessage }, cutForMs: cutForMs < 0 ? null : cutForMs }
}

/** Is anybody signed in to an applications server? To ask before it is destroyed: unlike `readServer`, nothing but the sessions can make it fail. */
export async function serverOccupied(target: AgentTarget, signal: AbortSignal): Promise<Pending | { status: "ok"; occupied: boolean }> {
  const r = await run(target, SERVER_OCCUPIED_COMMAND, signal, READ_TIMEOUT_MS)
  if (r.kind === "failed") return { status: "pending", detail: codeOnly(r.detail) }
  if (r.kind !== "answer") return pending(r)
  return typeof r.value.occupied === "boolean" ? { status: "ok", occupied: r.value.occupied } : { status: "pending", detail: "unreadable_answer" }
}

/**
 * Signs one person out of an applications server: session `id`, only while it is the
 * one of `sid`. `closed` is false when it is gone, or somebody else's by now. Windows
 * ends it after the answer: it may still be listed for a moment.
 */
export async function closeServerSession(target: AgentTarget, input: { id: number; sid: string }, signal: AbortSignal): Promise<{ ok: true; closed: boolean } | { ok: false; detail: string }> {
  const { id, sid } = input
  if (!isSessionId(id) || !SID.test(sid)) return failed("invalid_input")
  const r = await act(target, CLOSE_SERVER_SESSION_COMMAND, { id, sid }, undefined, signal)
  if (r.ok === false) return failed(codeOnly(r.detail))
  return typeof r.value.closed === "boolean" ? { ok: true, closed: r.value.closed } : failed("unreadable_answer")
}

/**
 * Signs out the people of an applications server who left their session `afterMs` ago or
 * more, but those whose SID is in `except`. `closed`: whose, by SID. As in
 * `closeServerSession`, Windows ends them after the answer.
 */
export async function signOutCutSessions(target: AgentTarget, input: { afterMs: number; except: string[] }, signal: AbortSignal): Promise<{ ok: true; closed: string[] } | { ok: false; detail: string }> {
  const { afterMs, except } = input
  if (!Number.isInteger(afterMs) || afterMs <= 0 || !except.every(sid => SID.test(sid))) return failed("invalid_input")
  const r = await act(target, SIGN_OUT_CUT_SESSIONS_COMMAND, { afterMs, except }, undefined, signal)
  if (r.ok === false) return failed(codeOnly(r.detail))
  const { closed } = r.value
  return Array.isArray(closed) && closed.every(sid => typeof sid === "string" && SID.test(sid)) ? { ok: true, closed } : failed("unreadable_answer")
}

/** Shows a message to these people, those whose session is still theirs. They go on without answering it. */
export async function warnServerSessions(target: AgentTarget, input: { sessions: { id: number; sid: string }[]; title: string; text: string }, signal: AbortSignal): Promise<Done> {
  const sessions = input.sessions.map(({ id, sid }) => ({ id, sid }))
  if (sessions.length > SERVER_SESSIONS_MAX || !sessions.every(s => isSessionId(s.id) && SID.test(s.sid))) return failed("invalid_input")
  const r = await act(target, WARN_SERVER_SESSIONS_COMMAND, { sessions, title: input.title, text: input.text }, undefined, signal)
  return r.ok === false ? failed(codeOnly(r.detail)) : { ok: true }
}

const PNG_START = Buffer.from("89504e470d0a1a0a", "hex")
/** A PNG by its first bytes, whole in base64, and not too big. What is in it is not looked at. */
function isIcon(value: unknown): value is string {
  if (typeof value !== "string") return false
  const bytes = Buffer.from(value, "base64")
  return bytes.length <= ICON_BYTES_MAX && bytes.subarray(0, PNG_START.length).equals(PNG_START) && bytes.toString("base64") === value
}
const isArgs = (value: unknown): value is string => typeof value === "string" && isProgramArgs(value)
const isIdentity = (value: unknown): value is string => typeof value === "string" && isAppIdentity(value)
const isNullOr = <T>(value: unknown, is: (v: unknown) => v is T): value is T | null => value === null || is(value)

const iconsFit = (programs: { icon: string | null }[]) => programs.reduce((sum, p) => sum + (p.icon?.length ?? 0), 0) <= MENU_ICONS_MAX

/** Null for one that is not what the script says: the whole answer is then refused. */
function startMenuProgram(value: unknown): StartMenuProgram | null {
  const { name, path, args, identity, icon } = (value ?? {}) as Record<string, unknown>
  if (typeof name !== "string" || !isAppName(name) || typeof path !== "string" || !isProgramPath(path)) return null
  if (!isNullOr(args, isArgs) || !isNullOr(identity, isIdentity) || !isNullOr(icon, isIcon)) return null
  return { name, path, args: args || null, identity, icon }
}

/**
 * The programs of the Start menu everybody has on a server, by name, without its
 * administration folder: 200 at most. Past 1 MiB of icons the next ones have none.
 */
export async function readStartMenu(target: AgentTarget, signal: AbortSignal): Promise<Pending | { status: "ok"; programs: StartMenuProgram[] }> {
  const r = await run(target, READ_START_MENU_COMMAND, signal, READ_TIMEOUT_MS)
  if (r.kind === "failed") return { status: "pending", detail: codeOnly(r.detail) }
  if (r.kind !== "answer") return pending(r)
  const said = r.value.programs
  const unreadable: Pending = { status: "pending", detail: "unreadable_answer" }
  if (!Array.isArray(said) || said.length > MENU_PROGRAMS_MAX) return unreadable
  const programs = said.map(startMenuProgram).filter(p => p !== null)
  if (programs.length !== said.length || !iconsFit(programs)) return unreadable
  return { status: "ok", programs }
}

/** An application as the servers of a pool are told of it. */
export type PublishedApp = { alias: string; name: string; path: string; args: string | null }
/** What publishApps sends. */
const publication = (apps: PublishedApp[], revision: number) => ({ revision, apps: apps.map(({ alias, name, path, args }) => ({ alias, name, path, args: args ?? "" })) })
/** Proxmox refuses more than 65,536 characters of input: a little less. */
const INPUT_MAX = 60 * 1024
/** Measured as it is sent: a character that is not ASCII takes six. */
const fitsOneCall = (input: object) => asciiJson(input).length <= INPUT_MAX
/** Whether a list fits in one call, whatever its number. */
export const publishable = (apps: PublishedApp[]) => fitsOneCall(publication(apps, Number.MAX_SAFE_INTEGER))

/** Null for one that is not what the script says: the whole answer is then refused. */
function programSeen(value: unknown): ProgramSeen | null {
  const { exists, icon } = (value ?? {}) as Record<string, unknown>
  return typeof exists !== "boolean" || !isNullOr(icon, isIcon) || (icon && !exists) ? null : { exists, icon }
}

/**
 * Whether each of 1 to 50 programs is on a server, and its icon, in the order asked.
 * Past 1 MiB of icons the next ones have none. `too_long`: the paths of a list that is
 * `publishable` never are.
 */
export async function readPrograms(target: AgentTarget, input: { paths: string[] }, signal: AbortSignal): Promise<Pending | { status: "ok"; programs: ProgramSeen[] }> {
  const { paths } = input
  if (paths.length < 1 || paths.length > CALL_MAX || !paths.every(isProgramPath)) return { status: "pending", detail: "invalid_input" }
  if (!fitsOneCall({ paths })) return { status: "pending", detail: "too_long" }
  const r = await run(target, READ_PROGRAMS_COMMAND, signal, READ_TIMEOUT_MS, { paths })
  if (r.kind === "failed") return { status: "pending", detail: codeOnly(r.detail) }
  if (r.kind !== "answer") return pending(r)
  const said = r.value.programs
  const unreadable: Pending = { status: "pending", detail: "unreadable_answer" }
  if (!Array.isArray(said) || said.length !== paths.length) return unreadable
  const programs = said.map(programSeen).filter(p => p !== null)
  return programs.length === said.length && iconsFit(programs) ? { status: "ok", programs } : unreadable
}

/**
 * Makes `apps` the applications of ours that a server lets people open: the others of
 * ours go, those an administrator added there stay. `missing`: the aliases whose
 * program is not on the server, written all the same. `too_long`: not `publishable`.
 * `revision`: higher at each call. One that comes to Windows after a higher one writes
 * nothing, and fails.
 */
export async function publishApps(
  target: AgentTarget,
  input: { apps: PublishedApp[]; revision: number },
  signal: AbortSignal,
): Promise<{ ok: true; missing: string[] } | { ok: false; detail: string }> {
  const { apps, revision } = publication(input.apps, input.revision)
  const aliases = new Set(apps.map(a => a.alias))
  if (apps.length > CALL_MAX || aliases.size !== apps.length || !Number.isSafeInteger(revision) || revision <= 0) return failed("invalid_input")
  if (!apps.every(a => isAppAlias(a.alias) && isAppName(a.name) && isProgramPath(a.path) && isProgramArgs(a.args))) return failed("invalid_input")
  if (!publishable(apps)) return failed("too_long")
  const r = await act(target, PUBLISH_APPS_COMMAND, { apps, revision }, undefined, signal)
  if (r.ok === false) return failed(codeOnly(r.detail))
  const { missing } = r.value
  if (!Array.isArray(missing) || !missing.every(a => aliases.has(a)) || new Set(missing).size !== missing.length) return failed("unreadable_answer")
  return { ok: true, missing }
}
