/**
 * A desktop, prepared for RDP before its first user (roadmap#285). Windows or
 * Linux: the steps are the same, and the questions too, each asked in the way of
 * the system that the guest says it runs (reconcilerRuntime.ts). What is said here
 * of Windows holds for Linux, but for the domains, which are for Windows only.
 * A server of a pool of applications is a desktop here, but for its last step: it
 * gets a role, and stays on.
 *
 * A desktop of a pool that offers RDP is booted once after its clone, named and
 * configured through the guest agent, then its certificate and machine SID are
 * read while nobody has had it: what the guest says is only believed then. It
 * is stopped and becomes `ready`. It stays `provisioning` meanwhile, and goes
 * one step further per pass, because a pass never waits for a guest:
 *
 * - `boot`: waits for a free slot (at most `maxConcurrentPerNode` desktops of
 *   the pool past this step per node, however long that takes), then is
 *   started. Not while the pool is paused, nor while its failures hold it back
 *   (see `prepBlock`). A VM the inventory shows on (a start that was
 *   never recorded) goes first, and is started like the others, which a VM
 *   really on accepts: the inventory may be late. Only in a pool that starts
 *   nothing does it go on as it is;
 * - `configure`: waits for the end of Windows' setup, then names the computer,
 *   turns RDP on with a certificate of its own, and Windows restarts. In a pool of
 *   applications, a system that cannot host them is refused before that;
 * - `join`: only in a pool with a domain. Once restarted under its name, the
 *   desktop joins it with a one-time password (domainJoin.ts), and Windows restarts.
 *   One that is a member already goes on, its password untouched;
 * - `verify`: once restarted, the name, the certificate, the SID and the
 *   address are asked for at every pass. In a pool with a domain, not before the
 *   desktop is a member of it, with its secure channel up, and has changed the
 *   password it joined with. Once they are stored, the VM is told to shut down;
 *   a stored certificate with this step is a shutdown still to be asked for;
 * - `stop`: waits for the VM to be stopped, then the desktop is `ready`;
 * - `role`: in a pool of applications, instead of the shutdown and of `stop`. The
 *   write that stores the certificate moves the server here. Windows is asked at every
 *   pass to go one step further with the role that lets people share it: it
 *   installs it, restarts, then says `ready`, and the server is `ready` with its VM on.
 *   It is the guest that remembers where it stands, so a ProxCenter that has just
 *   started asks the same thing. The server keeps its slot on its node meanwhile.
 *   Windows restarts in the middle of this step, and nothing in the database says it:
 *   see `roleLate` for when it ends.
 *
 * A server is `ready` by the end of `role` only. One that goes missing after that has
 * its certificate, and is `ready` again with its VM; any other starts over (see
 * `freeOrBoot`). What is done with a server that is ready is in appsServers.ts.
 *
 * In a pool that stops offering RDP meanwhile, a desktop is given back `ready`,
 * in error only if its VM is gone: at once while it waits for its boot; else shut down first, once
 * Windows is up and no configuration can be running in it. One that is prepared
 * already just ends its steps.
 *
 * Whatever the pool offers, a desktop only becomes `ready` when this pass's
 * inventory shows its own VM (see `free`): users are let in by VMID.
 *
 * The step is in the database, so another process goes on from there. A
 * failure stops the VM first and marks the desktop in error after, so that a
 * process that dies in between finds the same failure again. That stop is tried
 * once: an admin may start the VM afterwards to look into the template. Every
 * change is conditional on `provisioning` and on the step: a deletion wins.
 *
 * The agent takes one call at a time: a desktop has one question at most, whose
 * calls follow each other, and the next pass waits for a slow one instead of
 * asking again beside it. No step ends on its limit while a question is open, nor
 * before the desktop was asked a few times in a row: time that went by without a
 * pass (ProxCenter down, a long queue) says nothing about the desktop.
 */
import { Prisma, type VdiDesktop, type VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { APPS_LIMITS, isApps, ofServer } from "./appsPool"
import { DirectoryError } from "./directory"
import { claimComputer, recordedController } from "./domainJoin"
import { writtenSettings, type WrittenSettings } from "./poolRules"
import { cachedNode, holdLease, holdsLease, isOurs, LeaseLost, message, safeAudit, schedule, type Guests, type Pass, type PoolRow } from "./reconcilerPass"
import { ANSWER_CUT_MS, askOnce, mayEnd, noteLook, stepMemory, sweepSteps, type StepMemory } from "./stepLooks"
import { AGENT_SILENT, type WindowsIdentity } from "./windowsGuest"

/** A pass goes on without the answer of a desktop that takes longer; the next pass gets it. */
export const PREP_ANSWER_CUT_MS = ANSWER_CUT_MS
/** From the boot to a configured Windows: its first start ends its setup. */
const SETUP_LIMIT_MS = 15 * 60_000
/** From a configured Windows to one that joined its domain: a controller may be restarting. */
const JOIN_LIMIT_MS = 15 * 60_000
/** From the restart to a complete identity, and from the shutdown to a stopped VM, judged only on an answer. */
const STEP_LIMIT_MS = 5 * 60_000
/**
 * For a member of its domain whose secure channel is down: its controller may
 * be restarting, or Windows left to choose one that does not have the computer yet.
 */
const CHANNEL_LIMIT_MS = 30 * 60_000
/** The role of a server, up to the restart that ends it: 7 minutes on 2 processors at the lab. */
const ROLE_LIMIT_MS = 45 * 60_000
/** The end of a step whose questions all went unanswered: Proxmox out of reach all along. */
const STEP_HARD_LIMIT_MS = 15 * 60_000
/** Passes given to a listener that is not up after a `configureGuest` whose answer was lost, before another one. */
const LISTENER_PASSES = 2
/** After this, a `configureGuest` nobody heard of again has ended, and Windows restarted. */
const QUIET_MS = 3 * 60_000
/** Proxmox forces a VM off this long after a shutdown it took, even one whose answer was lost. */
const SHUTDOWN_LIMIT_MS = 120_000
/**
 * Windows restarts 5 s after `configureGuest` answered, or once its role is installed. Until then, and while it
 * goes down, a desktop whose name was right already gives a perfect identity;
 * a complete one after the restart takes 30 s at the very least.
 */
export const RESTART_MIN_MS = 45_000
const MAX_STARTS = 3
const MAX_REFUSED_AUDITED = 16

/** A Windows computer name: 15 characters at most, letters, digits and inner dashes, not only digits. */
export const WINDOWS_NAME = /^(?!\d+$)[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$/i

/** Failures of the template, not of one desktop: every other clone would end the same way. */
const TEMPLATE_CODES = ["rdp_not_generalized", "rdp_not_windows", "rdp_linux_incomplete", "rdp_apps_needs_server"]
const DESKTOP_CODES = [
  "rdp_boot_failed", "rdp_setup_timeout", "rdp_configure_failed", "rdp_no_address", "rdp_verify_failed", "rdp_stop_timeout",
  "rdp_domain_not_found", "rdp_domain_join_failed", "rdp_ad_name_taken", "rdp_ad_refused", "rdp_ad_unreachable",
  "rdp_role_failed", "rdp_role_timeout",
]
const isTemplateError = (code: string | null) => code !== null && TEMPLATE_CODES.includes(code)
/** Is it the code of a failed preparation? */
export const isPrepError = (code: string | null) => isTemplateError(code) || (code !== null && DESKTOP_CODES.includes(code))
/** So many desktops in error, whatever their codes, and the cause is most likely the pool's: no DHCP, wrong networks. */
export const MAX_PREP_ERRORS = 3

/** Details of our own, beside those of windowsGuest.ts. */
const VM_MISSING = "vm_missing"
const OLD_NAME = "old_name"
const NOT_LISTENING = "not_listening"
const NOT_RESTARTED = "not_restarted"
const NO_ADDRESS = "no_address"
const STILL_RUNNING = "still_running"
const OTHER_DOMAIN = "other_domain"
const NOT_JOINED = "not_joined"
const CHANNEL_DOWN = "channel_down"

/** Why a `joinDomain` failed (windowsScripts.ts): the desktop does not find the domain, 1355 being Windows' own word for it. */
const DOMAIN_NOT_FOUND = /^(?:resolve: |join: win32_1355 )/
/** It took too long, or the controller could not be reached: another try may do. */
const JOIN_AGAIN = /^join: (?:TimeoutException|win32_(?:53|64|121|1231|1311|1460|1722)) /
/** Of a member of its domain: the steps of `renewMachinePassword`, and what `readDomain` saw. */
const NO_CHANNEL = /^(?:(?:reset|renew|channel): |channel_down$)/
/** What a desktop that joined says of its domain when something is wrong. */
const ofDomain = (detail: string) => NO_CHANNEL.test(detail) || /^(?:not_joined$|domain: )/.test(detail)

/** `configureGuest` found an earlier run still going (the lock of windowsScripts.ts). */
const EARLIER_RUN = /^lock: busy\b/
/** A command of the script of a Linux desktop did not end in time. That script is made to be run again. */
const COMMAND_TIMED_OUT = /: TimeoutExpired /

/** The system a guest runs, once it is known. */
export interface KnownSystem {
  system?: "windows" | "linux" | "other"
}

/** What the reconciler remembers of a desktop in a step. Lost on a restart: a call is made again, a detail is missing. */
export interface PrepMemory extends StepMemory, KnownSystem {
  /** Why the last answer was not enough. */
  detail?: string
  /** Addresses refused by the last answer. */
  refused?: string[]
  /** The certificate served before the first `configureGuest`, empty when there was none; not set before that call. */
  before?: string
  /** When `configureGuest`, or `joinDomain`, last started: Windows restarts after either. */
  configuredAt?: number
  /** When a server said that it restarts, its role installed: the last time, and the first. */
  restartsAt?: number
  restartingSince?: number
  /** When a server in its role last said where it stands. */
  heardAt?: number
  /** Since when Proxmox says that a server in its role has no VM. */
  missingSince?: number
  /** When the last request to shut down ended, whatever its answer. */
  shutdownAt?: number
  /** Over the limit in a pool that stopped offering RDP: nothing more is tried, it is given back. The code says what did not end. */
  leaving?: string
  /** Passes left to the listener to come up. */
  patience?: number
  /** The secure channel was down in this step: it has the time of CHANNEL_LIMIT_MS. */
  channelLate?: true
  /** Since when every try to join said that the desktop does not find the domain. */
  lostSince?: number
}

/**
 * `waiting`: an answer, but the step is not over. `unread`: it says nothing of the secure
 * channel, and what was known of it stands. `silent`: a server in its role did not say where it stands.
 */
type Waiting = { kind: "waiting"; detail?: string; refused?: string[]; unread?: true; silent?: true }
type Failed = { kind: "failed"; code: string; detail?: string }
type ConfigureAnswer = Waiting | Failed | { kind: "configured" } | { kind: "idle" }
type JoinAnswer = Waiting | Failed | { kind: "joined" } | { kind: "idle" }
/** `renewed`: it is a member of its domain, with a password of its own. */
type VerifyAnswer = Waiting | Failed | { kind: "renewed" } | { kind: "verified"; machineSid: string; fingerprint: string; address: string }
type StopAnswer = Waiting | { kind: "stopped" }
/** `written`: the settings of the pool, written in Windows with the role. */
type RoleAnswer = Waiting | Failed | { kind: "hosting"; written: WrittenSettings }

/** What a desktop that starts the steps is written with. */
export const bootStep = (now: Date) => ({ state: "provisioning", prepStep: "boot", prepStepAt: now, attempts: 0, error: null })
/** The same for one whose identity was read, but that nobody had: it is read again. */
const startOver = (now: Date) => ({ ...bootStep(now), rdpCertFingerprint: null, machineSid: null })
const freed = { state: "ready", prepStep: null, prepStepAt: null, attempts: 0, error: null }

export const offersRdp = (pool: Pick<VdiPool, "protocols">) => pool.protocols.includes("rdp")

/**
 * Must `d`, a desktop with no user, be prepared before it is handed out? Not once
 * someone had it: the guest is not to be believed any more. Nor when Windows
 * would refuse its name, from before the pool offered RDP: it stays as it is.
 */
async function needsPreparation(pool: VdiPool, d: VdiDesktop): Promise<boolean> {
  if (!offersRdp(pool) || !WINDOWS_NAME.test(d.name) || d.rdpCertFingerprint || d.assignedVdiUserId || d.lastSessionEndAt) return false
  return (await prisma.vdiSession.count({ where: { desktopId: d.id } })) === 0
}

/** What a desktop whose VM is there and that has no user becomes: free, or on its way to be. */
export async function freeOrBoot(pass: Pass, pool: VdiPool, d: VdiDesktop) {
  if (isApps(pool)) {
    // Of the servers with a certificate, only one that was ready goes missing: the others fail in their step.
    if (d.state !== "error" || !d.rdpCertFingerprint) return startOver(pass.now)
    // It may come back from a backup, with the applications of that day.
    return { state: "ready", error: null, publishedApps: Prisma.DbNull, appsWrittenAt: null }
  }
  return (await needsPreparation(pool, d)) ? bootStep(pass.now) : { state: "ready", error: null }
}

/**
 * Why nothing more is cloned or booted in the pool, or null: a desktop that
 * failed because of its template, or MAX_PREP_ERRORS that failed for any reason
 * (then the most recent one). From before or found in this pass. The pool goes
 * on once these desktops are deleted; those past their boot always do.
 */
export function prepBlock(pass: Pick<Pass, "prepFailed">, pool: PoolRow): string | null {
  if (!offersRdp(pool)) return null
  const failed: { code: string; at: number }[] = []
  for (const d of pool.desktops) {
    // It says nothing of the template the pool has now.
    if (d.templateVmid !== null && d.templateVmid !== pool.templateVmid) continue
    if (d.state === "error") {
      if (isPrepError(d.error)) failed.push({ code: d.error!, at: d.updatedAt.getTime() })
    } else if (pass.prepFailed.has(d.id)) failed.push({ code: pass.prepFailed.get(d.id)!, at: Number.MAX_SAFE_INTEGER })
  }
  failed.sort((a, b) => b.at - a.at)
  const ofTemplate = failed.find(f => isTemplateError(f.code))
  return ofTemplate?.code ?? (failed.length >= MAX_PREP_ERRORS ? failed[0].code : null)
}

const steps = (pool: PoolRow) => pool.desktops.filter(d => d.state === "provisioning" && d.prepStep).sort((a, b) => a.vmid - b.vmid)
export const nodeOf = (d: VdiDesktop, guests: Guests) => cachedNode(d, guests) ?? d.node

function countByNode(desktops: VdiDesktop[], guests: Guests): Map<string, number> {
  const count = new Map<string, number>()
  for (const d of desktops) count.set(nodeOf(d, guests), (count.get(nodeOf(d, guests)) ?? 0) + 1)
  return count
}

const sinceStep = (pass: Pass, d: VdiDesktop) => pass.deps.now().getTime() - (d.prepStepAt ?? d.updatedAt).getTime()

/** The steps with a limit of their own. */
const LIMITS: Record<string, number> = { configure: SETUP_LIMIT_MS, join: JOIN_LIMIT_MS }

/**
 * Is a server late in `role`? One that is stopped while Windows ends its restart is lost
 * for nothing, so the limit of the step, from its start, only holds until it says `restarting`:
 *
 * - it may say so for minutes: Windows ends its installation before it goes down, with
 *   its agent still up. STEP_HARD_LIMIT_MS from the first time it did;
 * - anything else it says after that has the limit of the other steps, from the last time;
 * - silence ends nothing before STEP_HARD_LIMIT_MS of it, restart or not: a server that
 *   restarts is silent, and the answer that said so may be lost. It is counted from the last
 *   word of the server, or from when this process has the step without a gap: a ProxCenter
 *   that has just started, or was away, knows nothing of what came before;
 * - without a VM, as Proxmox says itself, there is nothing to wait for but the VM: the
 *   limit of the other steps, from the first time Proxmox said it.
 */
function roleLate(pass: Pass, d: VdiDesktop, mem: PrepMemory, answered: boolean, now: number): boolean {
  const { restartsAt, restartingSince, heardAt = 0, missingSince } = mem
  if (answered && missingSince !== undefined) return now - missingSince >= STEP_LIMIT_MS
  const late = restartingSince !== undefined || sinceStep(pass, d) >= ROLE_LIMIT_MS
  if (!answered) return late && now - Math.max(mem.since, heardAt) >= STEP_HARD_LIMIT_MS
  if (restartingSince === undefined || restartsAt === undefined) return late
  return heardAt === restartsAt ? now - restartingSince >= STEP_HARD_LIMIT_MS : now - restartsAt >= STEP_LIMIT_MS
}

/** Does the step of `d` end on its limit? `answered`: the question that just ended got a real answer. */
function overdue(pass: Pass, d: VdiDesktop, answered: boolean): boolean {
  const mem = memoryOf(pass, d)
  const now = pass.deps.now().getTime()
  if (d.prepStep === "role") return mayEnd(mem, roleLate(pass, d, mem, answered, now), now)
  const limit = LIMITS[d.prepStep ?? ""] ?? (mem.channelLate && mem.detail !== NOT_JOINED ? CHANNEL_LIMIT_MS : STEP_LIMIT_MS)
  // A wrong DNS is the setting to put right most often: it is said sooner than the limit of the step.
  const lost = mem.lostSince !== undefined && now - mem.lostSince >= STEP_LIMIT_MS
  return mayEnd(mem, lost || sinceStep(pass, d) >= (answered ? limit : Math.max(limit, STEP_HARD_LIMIT_MS)), now)
}

/** Proxmox answered: no VM of ours under that VMID. */
class NoSuchVm extends Error {}
/** Proxmox did not say where the VM is: nothing was tried on it. */
class NotAsked extends Error {}

/**
 * The desktop where its VM is now, or null when it has none: gone, or the
 * VMID belongs to another VM. Asked to Proxmox itself, for a question to its
 * agent as for a write: the inventory cache may predate the clone, and shows the
 * old name of a VMID that changed hands. Throws when Proxmox does not answer.
 */
export async function located(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<VdiDesktop | null> {
  const live = await pass.deps.guestOnPve(pool, d.vmid, cachedNode(d, guests)).catch(e => { throw new NotAsked(message(e)) })
  return live?.name === d.name ? { ...d, node: live.node } : null
}

/**
 * Same, right before a write: behind the lease, and null when the desktop left
 * its step since the pass read it (deleted, most likely), or is not `still` as
 * given: the VM is not ours to touch any more. A VM that is not there is a NoSuchVm.
 */
export async function locatedForWrite(
  pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, still: Prisma.VdiDesktopWhereInput = { state: "provisioning", prepStep: d.prepStep },
): Promise<VdiDesktop | null> {
  const vm = await located(pass, pool, d, guests)
  await holdLease(pass)
  if (!vm) throw new NoSuchVm("no such VM")
  return (await prisma.vdiDesktop.count({ where: { ...still, id: d.id } })) === 1 ? vm : null
}

/** `locatedForWrite` for a question: without a VM to write to, what the question answers. */
async function targetOf(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<{ kind: "target"; vm: VdiDesktop } | Waiting> {
  try {
    const vm = await locatedForWrite(pass, pool, d, guests)
    return vm ? { kind: "target", vm } : { kind: "waiting" }
  } catch (e) {
    if (e instanceof NoSuchVm) return { kind: "waiting", detail: VM_MISSING }
    throw e
  }
}

/** Write `data` if the desktop is still in the step this pass found it in. */
async function advance(d: VdiDesktop, data: Prisma.VdiDesktopUncheckedUpdateManyInput, extra: Prisma.VdiDesktopWhereInput = {}): Promise<boolean> {
  const { count } = await prisma.vdiDesktop.updateMany({ where: { id: d.id, state: "provisioning", prepStep: d.prepStep, ...extra }, data })
  if (count === 1) Object.assign(d, data)
  return count === 1
}

/**
 * Makes `d` ready, its steps over, only if this pass's inventory shows its own
 * VM: a user would be shown whatever is under the VMID. What the inventory does
 * not show is asked to Proxmox itself, since the cache may predate the clone.
 * No VM of ours there either: the desktop is `vm_missing`, and comes back with its
 * VM. Otherwise it stays in its step, for the next pass to see, but a VM the
 * inventory still does not show at the hard limit of the step is `vm_missing`
 * too: its desktop would hold a slot for good, and could not be deleted.
 * A server of applications needs `hosting`, the answer that its role is in service:
 * without it, it is neither freed nor missing, whatever led here.
 * Returns whether it was freed.
 */
async function free(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests | null, hosting?: WrittenSettings): Promise<boolean> {
  if (isApps(pool) && !hosting) return false
  // A failed /cluster/resources reads as no guest at all.
  if (!guests?.size) return false
  if (isOurs(d, guests)) return advance(d, { ...freed, ...hosting })
  if (pass.silent.has(pool.connectionId)) return false
  let vm: VdiDesktop | null
  try {
    vm = await located(pass, pool, d, guests)
  } catch (e) {
    pass.silent.add(pool.connectionId)
    console.error(`[vdi-reconciler] desktop ${d.id} (VMID ${d.vmid}) not given back, its VM cannot be looked up:`, message(e))
    return false
  }
  if (vm && !overdue(pass, d, false)) return false
  if (await advance(d, { state: "error", error: VM_MISSING, prepStep: null, prepStepAt: null, ...hosting })) {
    const why = vm ? "Proxmox has its VM, but the inventory still does not show it" : "its VM is gone, or the VMID belongs to another one"
    console.warn(`[vdi-reconciler] desktop ${d.id} (VMID ${d.vmid}) not given back, ${VM_MISSING}: ${why}`)
  }
  return false
}

const memoryOf = (pass: Pass, d: VdiDesktop): PrepMemory => stepMemory(pass.memory.prep, d.id, `${d.prepStep} ${d.prepStepAt?.getTime()}`, pass.deps.now().getTime())

/** This pass has the desktop: whether one had it lately decides what its looks are worth. */
const noteSeen = (pass: Pass, d: VdiDesktop) => noteLook(memoryOf(pass, d), pass.deps.now().getTime())

/**
 * The answer to `question` about `d`, or null when there is none yet: it
 * failed, or took longer than a pass waits. A question still open is not asked
 * again: this pass, or a later one, takes the answer when it comes.
 */
const ask = <T>(pass: Pass, d: VdiDesktop, question: () => Promise<T>): Promise<T | null> =>
  askOnce(memoryOf(pass, d), () => pass.deps.now().getTime(), question, e => {
    if (!(e instanceof LeaseLost)) console.error(`[vdi-reconciler] preparation of desktop ${d.id} (VMID ${d.vmid}), no answer:`, message(e))
  })

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

const waitingOn = (r: { status: "pending"; detail?: string }): Waiting => ({ kind: "waiting", detail: r.detail })

/**
 * Whether a `configureGuest` whose answer was lost did its work: the desktop has
 * its name, and serves another certificate than before that call. The name alone
 * is no proof: a template that was never generalised may bear it. On Linux the
 * certificate is a file, there before the work is done: the restart ends it. Asked
 * again before that, a Linux whose work is done only asks for its restart again.
 */
const wasConfigured = (mem: PrepMemory, d: VdiDesktop, seen: WindowsIdentity) =>
  mem.before !== undefined && seen.status === "ok" && sameName(seen.computerName, d.name) && seen.certFingerprint !== mem.before
  && (mem.system !== "linux" || seen.rdpListening)

/** Not known to have ended: one of this process, or one from before it, which it never heard of. */
const configurationMayRun = (pass: Pass, mem: PrepMemory) => pass.deps.now().getTime() - Math.max(mem.since, mem.configuredAt ?? 0) < QUIET_MS

/** A Windows 10 or 11 for several sessions, despite its name: it has no roles to install. */
const NOT_A_SERVER = /^ServerRdsh/i
/** What a pool of applications needs. `edition` is Windows' own word: ServerStandard, ServerDatacenter, Professional. */
const hostsApps = (edition: string, build: number) => edition.startsWith("Server") && !NOT_A_SERVER.test(edition) && build >= APPS_LIMITS.build
/** For the audit log: the guest may say anything. */
const systemName = (edition: string, build: number) => `${/^\w{1,40}$/.test(edition) ? edition : "unknown"} ${build}`

async function configure(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<ConfigureAnswer> {
  const mem = memoryOf(pass, d)
  const vm = await located(pass, pool, d, guests)
  if (!vm) return { kind: "waiting", detail: VM_MISSING }
  const state = await pass.deps.guestState(pool, vm, mem)
  // Whatever a Linux lacks: it cannot join the domain of its pool.
  if (state.status === "not_windows" || (mem.system === "linux" && pool.domainId)) return { kind: "failed", code: isApps(pool) ? "rdp_apps_needs_server" : "rdp_not_windows" }
  if (state.status === "missing") return { kind: "failed", code: "rdp_linux_incomplete", detail: state.missing.join(", ") }
  if (state.status === "pending") return waitingOn(state)
  if (isApps(pool) && "edition" in state && !hostsApps(state.edition, state.build)) return { kind: "failed", code: "rdp_apps_needs_server", detail: systemName(state.edition, state.build) }
  if (!offersRdp(pool)) return configurationMayRun(pass, mem) ? { kind: "waiting" } : { kind: "idle" }

  const seen = await pass.deps.guestIdentity(pool, vm, mem)
  if (wasConfigured(mem, d, seen)) return { kind: "configured" }
  // The agent went silent: the certificate of before is not known.
  if (seen.status === "pending" && !seen.detail) return waitingOn(seen)
  // It may be done, with a listener that is not up yet.
  if (seen.status === "pending" && mem.patience) {
    mem.patience--
    return waitingOn(seen)
  }

  const target = await targetOf(pass, pool, d, guests)
  if (target.kind !== "target") return target
  mem.before ??= seen.status === "ok" ? seen.certFingerprint : ""
  mem.configuredAt = pass.deps.now().getTime()
  const done = await pass.deps.configureGuest(pool, target.vm, mem)
  if (done.ok === true) {
    // The firewall of Windows is as new: who it lets in is to be written again (rdpSources.ts).
    if (d.rdpSources.length > 0) await prisma.vdiDesktop.updateMany({ where: { id: d.id }, data: { rdpSourcesUnsure: true } })
    if ("warning" in done) console.warn(`[vdi-reconciler] desktop ${d.id} (VMID ${d.vmid}) configured for RDP, with a warning:`, done.warning)
    return { kind: "configured" }
  }
  // It may have been done all the same, or be under way: the next pass looks.
  if (done.detail === AGENT_SILENT || EARLIER_RUN.test(done.detail)) {
    mem.patience = LISTENER_PASSES
    return { kind: "waiting", detail: done.detail }
  }
  if (mem.system === "linux" && COMMAND_TIMED_OUT.test(done.detail)) return { kind: "waiting", detail: done.detail }
  return { kind: "failed", code: "rdp_configure_failed", detail: done.detail }
}

const domainOf = (domainId: string) => prisma.vdiDomain.findUniqueOrThrow({ where: { id: domainId }, select: { dnsName: true, controllers: true } })

/** What a directory that did not do as asked means for the join of a desktop. */
function joinRefused(code: DirectoryError["code"]): Waiting | Failed {
  if (code === "ad_unreachable" || code === "ad_certificate") return { kind: "waiting", detail: code }
  return code === "ad_name_taken" ? { kind: "failed", code: "rdp_ad_name_taken" } : { kind: "failed", code: "rdp_ad_refused", detail: code }
}

/**
 * Windows is asked first: a desktop that has joined, even one whose answer was
 * lost, never has its password changed. While a join may still be under way it
 * gives no answer (`readDomain`), so nothing is done beside it. The one-time password
 * is drawn for this call and kept nowhere.
 */
async function join(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<JoinAnswer> {
  const mem = memoryOf(pass, d)
  const vm = await located(pass, pool, d, guests)
  if (!vm) return { kind: "waiting", detail: VM_MISSING }
  // Whatever its secure channel is worth: `verify` looks at it.
  const seen = await pass.deps.readDomain(pool, vm, null)
  if (seen.status === "pending") return waitingOn(seen)
  if (!offersRdp(pool)) return { kind: "idle" }
  if (!pool.domainId) return { kind: "joined" }
  if (seen.joined && !sameName(seen.domain, (await domainOf(pool.domainId)).dnsName)) return { kind: "failed", code: "rdp_domain_join_failed", detail: OTHER_DOMAIN }
  // Not restarted yet.
  if (!sameName(seen.computerName, d.name)) return { kind: "waiting", detail: OLD_NAME }
  if (seen.joined) return { kind: "joined" }

  let computer: Awaited<ReturnType<typeof claimComputer>>
  try {
    computer = await claimComputer(pass, pool.domainId, d, async data => {
      await holdLease(pass)
      return advance(d, data)
    })
  } catch (e) {
    if (e instanceof DirectoryError) return joinRefused(e.code)
    throw e
  }
  if (!computer) return { kind: "waiting" }
  const target = await targetOf(pass, pool, d, guests)
  if (target.kind !== "target") return target
  mem.configuredAt = pass.deps.now().getTime()
  const done = await pass.deps.joinDomain(pool, target.vm, computer)
  if (done.ok === true) return { kind: "joined" }
  if (done.detail === AGENT_SILENT || DOMAIN_NOT_FOUND.test(done.detail) || JOIN_AGAIN.test(done.detail)) return { kind: "waiting", detail: done.detail }
  return { kind: "failed", code: "rdp_domain_join_failed", detail: done.detail }
}

/**
 * What is still missing before a desktop that joined is believed, or null. It is
 * asked about the controller that has its computer: another may not have it yet.
 */
async function membership(pass: Pass, pool: VdiPool, d: VdiDesktop, vm: VdiDesktop, guests: Guests): Promise<VerifyAnswer | null> {
  if (!pool.domainId) return null
  const domain = await domainOf(pool.domainId)
  const controller = recordedController(domain, d.adController)
  const seen = await pass.deps.readDomain(pool, vm, controller)
  if (seen.status === "pending") return { ...waitingOn(seen), unread: true }
  if (!seen.joined) return { kind: "waiting", detail: NOT_JOINED }
  if (!sameName(seen.domain, domain.dnsName)) return { kind: "failed", code: "rdp_domain_join_failed", detail: OTHER_DOMAIN }
  if (d.adJoinedAt) return seen.channel ? null : { kind: "waiting", detail: CHANNEL_DOWN }
  // A channel that is down is no reason to wait: this puts it on that controller first.
  const target = await targetOf(pass, pool, d, guests)
  if (target.kind !== "target") return target
  // It can be done twice: a lost answer costs nothing.
  const done = await pass.deps.renewMachinePassword(pool, target.vm, { domain: domain.dnsName, controller })
  if (done.ok === true) return { kind: "renewed" }
  if (NO_CHANNEL.test(done.detail)) return { kind: "waiting", detail: done.detail }
  return { kind: "waiting", detail: seen.channel ? done.detail : CHANNEL_DOWN, unread: true }
}

async function verify(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<VerifyAnswer> {
  const vm = await located(pass, pool, d, guests)
  if (!vm) return { kind: "waiting", detail: VM_MISSING }
  const missing = await membership(pass, pool, d, vm, guests)
  if (missing) return missing
  const mem = memoryOf(pass, d)
  if (NO_CHANNEL.test(mem.detail ?? "")) mem.detail = undefined
  const seen = await pass.deps.guestIdentity(pool, vm, mem)
  if (seen.status === "pending") return waitingOn(seen)
  // Not restarted yet.
  if (!sameName(seen.computerName, d.name)) return { kind: "waiting", detail: OLD_NAME }
  // On Linux nothing listens before the first user: this says that it has restarted.
  if (!seen.rdpListening) return { kind: "waiting", detail: mem.system === "linux" ? NOT_RESTARTED : NOT_LISTENING }
  const found = await pass.deps.desktopAddress(pool, vm)
  if ("refused" in found) return { kind: "waiting", detail: NO_ADDRESS, refused: found.refused.slice(0, MAX_REFUSED_AUDITED) }
  return { kind: "verified", machineSid: seen.machineSid, fingerprint: seen.certFingerprint, address: found.address }
}

async function stopped(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<StopAnswer> {
  const vm = await located(pass, pool, d, guests)
  if (!vm) return { kind: "waiting", detail: VM_MISSING }
  return (await pass.deps.desktopStopped(pool, vm)) ? { kind: "stopped" } : { kind: "waiting", detail: STILL_RUNNING }
}

/**
 * One step further with the role of a server. The script in Windows knows where it
 * stands, and never installs the role twice: a lost answer, or a ProxCenter that
 * forgot, costs nothing but another question.
 */
async function role(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<RoleAnswer> {
  const target = await targetOf(pass, pool, d, guests)
  if (target.kind !== "target") return target
  const done = await pass.deps.prepareAppsServer(pool, target.vm)
  // Silent: what it said before stands.
  if (done.ok === false) return done.detail === AGENT_SILENT ? { kind: "waiting", silent: true } : { kind: "failed", code: "rdp_role_failed", detail: done.detail }
  if (done.state === "ready") return { kind: "hosting", written: writtenSettings(pool) }
  // Noted when it says it: a pass may take this answer later.
  const mem = memoryOf(pass, d)
  const now = pass.deps.now().getTime()
  mem.heardAt = now
  if (done.state === "restarting") Object.assign(mem, { restartsAt: now, restartingSince: mem.restartingSince ?? now })
  return { kind: "waiting", detail: done.state }
}

/** Not before Windows had the time to restart. */
const mayAskRole = (pass: Pass, d: VdiDesktop) => pass.deps.now().getTime() - (memoryOf(pass, d).restartsAt ?? 0) >= RESTART_MIN_MS

/**
 * The ready desktops nobody ever had, in a pool that gained RDP: they are
 * prepared after all, but only as many at once as there are free slots, so that
 * the pool keeps desktops to hand out. The others stay `ready` until their
 * turn. One that a user takes meanwhile stays theirs, never prepared. None goes
 * while the pool is held back by its failures, or paused.
 */
async function sendBack(pass: Pass, pool: PoolRow, guests: Guests) {
  if (!pool.enabled || prepBlock(pass, pool)) return
  const taken = countByNode(steps(pool), guests)
  for (const d of pool.desktops.toSorted((a, b) => a.vmid - b.vmid)) {
    const node = nodeOf(d, guests)
    if (d.state !== "ready" || (taken.get(node) ?? 0) >= pool.maxConcurrentPerNode) continue
    if (!isOurs(d, guests) || !(await needsPreparation(pool, d))) continue
    const data = bootStep(pass.now)
    // A user may be taking it at this very moment: the claim wins.
    const { count } = await prisma.vdiDesktop.updateMany({
      where: { id: d.id, state: "ready", assignedVdiUserId: null, rdpCertFingerprint: null, lastSessionEndAt: null, sessions: { none: {} } }, data,
    })
    if (count === 0) continue
    Object.assign(d, data)
    taken.set(node, (taken.get(node) ?? 0) + 1)
  }
}

/** The desktops that wait for a boot in a pool that stopped offering RDP: nothing to prepare. */
async function freeBoots(pass: Pass, pool: PoolRow, guests: Guests | null) {
  if (offersRdp(pool)) return
  for (const d of steps(pool)) {
    // If RDP comes back, sendBack takes it again.
    if (d.prepStep !== "boot") continue
    noteSeen(pass, d)
    await free(pass, pool, d, guests)
  }
}

/**
 * The questions to every desktop in a step, all at once, and what the answers
 * change. No PVE write is made here, only `configureGuest`, `joinDomain`,
 * `renewMachinePassword` and `prepareAppsServer` in the guest, and the computers of a domain.
 * `guests` is null when the inventory cannot be read: nothing is asked then, and
 * nobody is judged.
 */
export async function readPrepSteps(pass: Pass, pools: { pool: PoolRow; guests: Guests | null }[]) {
  sweepSteps(pass.memory.prep, new Set(pools.flatMap(p => steps(p.pool).map(d => d.id))))
  const reads: Promise<() => Promise<void>>[] = []
  const live = pools.filter(({ pool, guests }) => !pool.deletingAt && guests)
  for (const { pool, guests } of live) {
    const look = <T>(d: VdiDesktop, question: (pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests) => Promise<T>, apply: (pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: T | null) => Promise<void>) => {
      noteSeen(pass, d)
      reads.push(ask(pass, d, () => question(pass, pool, d, guests!)).then(r => () => apply(pass, pool, d, guests!, r)))
    }
    for (const d of steps(pool)) {
      if (d.prepStep === "configure") {
        look(d, configure, configureAnswered)
      } else if (d.prepStep === "join" && sinceStep(pass, d) >= RESTART_MIN_MS) {
        look(d, join, joinAnswered)
      } else if (d.prepStep === "verify" && !d.rdpCertFingerprint && (d.adJoinedAt || sinceStep(pass, d) >= RESTART_MIN_MS)) {
        // `adJoinedAt`: this Windows was seen after its restart.
        look(d, verify, verifyAnswered)
      } else if (d.prepStep === "stop") {
        look(d, stopped, stopAnswered)
      } else if (d.prepStep === "role" && mayAskRole(pass, d)) {
        look(d, role, roleAnswered)
      }
    }
  }
  // One after the other: of two desktops with the same SID, the second must see the first.
  for (const apply of await Promise.all(reads)) {
    if (!(await holdsLease(pass))) return
    await apply()
  }
  // Last: the answers may have freed slots, or found out that the pool must be held back.
  for (const { pool, guests } of live) await sendBack(pass, pool, guests!)
  for (const { pool, guests } of live) await freeBoots(pass, pool, guests)
}

/** The step is not over: keeps why, and ends it on its limit. `code` may depend on what is missing. */
async function notYet(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: Waiting | null, code: (mem: PrepMemory) => string) {
  const mem = memoryOf(pass, d)
  // An agent that is silent for once does not erase what it said before.
  if (r?.detail && !(r.unread && NO_CHANNEL.test(mem.detail ?? ""))) Object.assign(mem, { detail: r.detail, refused: r.refused })
  if (d.prepStep === "verify" && NO_CHANNEL.test(mem.detail ?? "")) mem.channelLate = true
  if (!overdue(pass, d, r !== null && !r.silent)) return
  if (!offersRdp(pool)) return leaveOn(pass, pool, d, guests, code(mem))
  fail(pass, pool, d, guests, code(mem), { ...(mem.detail && { detail: mem.detail }), ...(mem.refused && { refused: mem.refused }) })
}

/**
 * In a pool that no longer offers RDP, a desktop over the limit of its step is
 * free with its VM as it is: forcing it off could cut Windows off in its setup,
 * and a free desktop may be on. Not while it may be about to restart or to go
 * off, though: a user would be cut off.
 */
async function leaveOn(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, code: string) {
  const mem = memoryOf(pass, d)
  mem.leaving = code
  const goesOff = mem.shutdownAt !== undefined && pass.deps.now().getTime() - mem.shutdownAt < SHUTDOWN_LIMIT_MS
  if (goesOff || configurationMayRun(pass, mem)) return
  if (await free(pass, pool, d, guests)) console.warn(`[vdi-reconciler] desktop ${d.id} (VMID ${d.vmid}) given back without its preparation for RDP, which its pool stopped offering: ${code}`)
}

async function configureAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: ConfigureAnswer | null) {
  if (r?.kind === "configured") await advance(d, { prepStep: pool.domainId ? "join" : "verify", prepStepAt: pass.deps.now() })
  else if (r?.kind === "idle" || (r?.kind === "failed" && !offersRdp(pool))) await shutDown(pass, pool, d, guests)
  else if (r?.kind === "failed") fail(pass, pool, d, guests, r.code, r.detail ? { detail: r.detail } : {})
  else await notYet(pass, pool, d, guests, r, () => "rdp_setup_timeout")
}

async function joinAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: JoinAnswer | null) {
  if (r?.kind === "joined") return void await advance(d, { prepStep: "verify", prepStepAt: pass.deps.now() })
  if (r?.kind === "idle" || (r?.kind === "failed" && !offersRdp(pool))) return shutDown(pass, pool, d, guests)
  if (r?.kind === "failed") return fail(pass, pool, d, guests, r.code, r.detail ? { detail: r.detail } : {})
  const mem = memoryOf(pass, d)
  if (r?.detail && DOMAIN_NOT_FOUND.test(r.detail)) mem.lostSince ??= pass.deps.now().getTime()
  else if (r) mem.lostSince = undefined
  await notYet(pass, pool, d, guests, r, ({ detail = "" }) => {
    if (DOMAIN_NOT_FOUND.test(detail)) return "rdp_domain_not_found"
    return detail === "ad_unreachable" || detail === "ad_certificate" ? "rdp_ad_unreachable" : "rdp_domain_join_failed"
  })
}

/** The desktop is of its domain, its one-time password is worth nothing any more. What is left has the time of a step of its own. */
async function recordJoin(pass: Pass, pool: VdiPool, d: VdiDesktop) {
  const now = pass.deps.now()
  if (!(await advance(d, { adJoinedAt: now, prepStepAt: now }, { adJoinedAt: null }))) return
  // A tenant reads this row: it knows its domains by their name only.
  const domain = pool.domainId && await prisma.vdiDomain.findUnique({ where: { id: pool.domainId }, select: { name: true } })
  await safeAudit(pass, {
    action: "vdi.desktop.domain_join", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name,
    tenantId: pool.tenantId, details: { poolId: pool.id, vmid: d.vmid, domainId: pool.domainId, domain: domain ? domain.name : null, objectGuid: d.adObjectGuid },
  })
}

/** Did a desktop that has restarted answer? A script that ran there and failed says so too. */
const isBack = (r: VerifyAnswer) => r.kind !== "waiting" || (r.detail !== undefined && ![OLD_NAME, NOT_RESTARTED, VM_MISSING].includes(r.detail))

async function verifyAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: VerifyAnswer | null) {
  if (r?.kind === "renewed") await recordJoin(pass, pool, d)
  if (r && !offersRdp(pool) && isBack(r)) return shutDown(pass, pool, d, guests)
  if (r?.kind === "renewed") return
  if (r?.kind === "failed") return fail(pass, pool, d, guests, r.code, r.detail ? { detail: r.detail } : {})
  if (r?.kind !== "verified") {
    return notYet(pass, pool, d, guests, r, ({ detail = "" }) => (detail === NO_ADDRESS ? "rdp_no_address" : ofDomain(detail) ? "rdp_domain_join_failed" : "rdp_verify_failed"))
  }
  const { fingerprint, machineSid, address } = r
  const other = await prisma.vdiDesktop.findFirst({
    where: { poolId: pool.id, id: { not: d.id }, OR: [{ machineSid }, { rdpCertFingerprint: fingerprint }] }, select: { id: true }, orderBy: { id: "asc" },
  })
  if (other) return fail(pass, pool, d, guests, "rdp_not_generalized", { fingerprint, machineSid, otherDesktopId: other.id })
  // In one write for a server: a stored certificate in this step is a shutdown to ask for.
  const next = isApps(pool) ? { prepStep: "role" } : {}
  if (!(await advance(d, { rdpCertFingerprint: fingerprint, machineSid, prepStepAt: pass.deps.now(), ...next }, { rdpCertFingerprint: null }))) return
  await safeAudit(pass, {
    action: "vdi.desktop.prepare", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name,
    tenantId: pool.tenantId, details: { poolId: pool.id, vmid: d.vmid, fingerprint, machineSid, address },
  })
}

async function stopAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: StopAnswer | null) {
  if (r?.kind !== "stopped") return notYet(pass, pool, d, guests, r, () => "rdp_stop_timeout")
  // Shut down unprepared while the pool did not offer RDP: if it does again, everything starts over.
  // A server has no such step: it is not known to have its role.
  if (!isApps(pool) && (d.rdpCertFingerprint || !offersRdp(pool))) await free(pass, pool, d, guests)
  else await advance(d, startOver(pass.deps.now()))
}

async function roleAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: RoleAnswer | null) {
  if (r?.kind === "hosting") await free(pass, pool, d, guests, r.written)
  else if (r?.kind === "failed") fail(pass, pool, d, guests, r.code, { detail: r.detail })
  else {
    const mem = memoryOf(pass, d)
    if (r?.detail === VM_MISSING) mem.missingSince ??= pass.deps.now().getTime()
    else if (r) mem.missingSince = undefined
    await notYet(pass, pool, d, guests, r, () => "rdp_role_timeout")
  }
}

/**
 * Force the VM off, once, then mark the desktop. Not scheduled, the lease lost, or
 * Proxmox silent about whose VM it is: the next pass finds the same failure. That
 * silence ends too, on the hard limit of the step: the desktop could not be deleted.
 */
function fail(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, code: string, details: Record<string, unknown> = {}) {
  const step = d.prepStep
  pass.prepFailed.set(d.id, code)
  schedule(pass, {
    pool,
    about: d.id,
    node: nodeOf(d, guests),
    run: async () => {
      const vm = await locatedForWrite(pass, pool, d, guests)
      if (vm) await pass.deps.stopDesktop(pool, vm)
    },
    done: async r => {
      if (r.status === "rejected") {
        if (r.reason instanceof LeaseLost) return
        if (r.reason instanceof NotAsked && sinceStep(pass, d) < STEP_HARD_LIMIT_MS) return
        if (!(r.reason instanceof NoSuchVm)) console.error(`[vdi-reconciler] stop of desktop ${d.id} after ${code} failed:`, message(r.reason))
      }
      if (!(await advance(d, { state: "error", error: code, prepStep: null, prepStepAt: null }))) return
      pass.report.failed++
      console.error(`[vdi-reconciler] preparation of desktop ${d.id} (VMID ${d.vmid}) failed in ${step}: ${code}`, details.detail ?? "")
      await safeAudit(pass, {
        action: "vdi.desktop.provision", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name,
        tenantId: pool.tenantId, status: "failure", errorMessage: code, details: { poolId: pool.id, vmid: d.vmid, step, ...details, ...ofServer(pool) },
      })
    },
  })
}

/** The starts and shutdowns the steps of the pool call for, through the capped queue. */
export async function schedulePrepSteps(pass: Pass, pool: PoolRow, guests: Guests | null) {
  if (!guests || pool.deletingAt || pass.leaseLost) return
  const inStep = steps(pool)
  for (const d of inStep.filter(x => x.prepStep === "verify" && x.rdpCertFingerprint)) {
    noteSeen(pass, d)
    await shutDown(pass, pool, d, guests)
  }
  // Those of a pool that stopped offering RDP only wait for the inventory to show their VM.
  if (!offersRdp(pool)) return
  const booting = inStep.filter(d => d.prepStep === "boot")
  for (const d of booting.filter(x => x.attempts >= MAX_STARTS)) fail(pass, pool, d, guests, "rdp_boot_failed")

  const startable = pool.enabled && !prepBlock(pass, pool)
  const busy = countByNode(inStep.filter(d => d.prepStep !== "boot"), guests)
  const shownOn = (d: VdiDesktop) => isOurs(d, guests) && guests.get(d.vmid)!.status === "running"
  // The clone may still work on the config of the VM after its task (addresses, QoS): it is not started meanwhile.
  const waiting = booting.filter(x => x.attempts < MAX_STARTS && !pass.deps.builds.provisioning(pool.connectionId, x.vmid))
  for (const d of [...waiting.filter(shownOn), ...waiting.filter(x => !shownOn(x))]) {
    const node = nodeOf(d, guests)
    const n = busy.get(node) ?? 0
    if (n >= pool.maxConcurrentPerNode) continue
    const goesOn = startable
      ? scheduleStart(pass, pool, d, guests)
      // Left there, the VM would stay on for as long as the pool is held.
      : shownOn(d) && await advance(d, { prepStep: "configure", prepStepAt: pass.deps.now() })
    if (goesOn) busy.set(node, n + 1)
  }
}

function scheduleStart(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): boolean {
  let started = false
  return schedule(pass, {
    pool,
    about: d.id,
    node: nodeOf(d, guests),
    run: async () => {
      const vm = await locatedForWrite(pass, pool, d, guests)
      if (!vm) return
      await pass.deps.startDesktop(pool, vm)
      started = true
    },
    done: async r => {
      if (r.status === "fulfilled") {
        // Counted from now: results are recorded when the whole queue has ended, which may be minutes after the start.
        if (started) await advance(d, { prepStep: "configure", prepStepAt: pass.deps.now() })
        return
      }
      if (r.reason instanceof LeaseLost) return
      console.error(`[vdi-reconciler] start of desktop ${d.id} (VMID ${d.vmid}) for its preparation failed:`, message(r.reason))
      if (r.reason instanceof NotAsked) return
      if (await advance(d, { attempts: d.attempts + 1 }) && d.attempts >= MAX_STARTS) fail(pass, pool, d, guests, "rdp_boot_failed")
    },
  })
}

/** Asks for the shutdown, unless the desktop is being given back as it is: another request would only put that off. */
async function shutDown(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests) {
  const { leaving } = memoryOf(pass, d)
  if (leaving && !offersRdp(pool)) await leaveOn(pass, pool, d, guests, leaving)
  else scheduleShutdown(pass, pool, d, guests)
}

function scheduleShutdown(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests) {
  let asked = false
  schedule(pass, {
    pool,
    about: d.id,
    node: nodeOf(d, guests),
    run: async () => {
      const vm = await locatedForWrite(pass, pool, d, guests)
      if (!vm) return
      try {
        await pass.deps.shutdownDesktop(pool, vm)
      } finally {
        memoryOf(pass, d).shutdownAt = pass.deps.now().getTime()
      }
      asked = true
    },
    done: async r => {
      if (r.status === "fulfilled") {
        if (asked) await advance(d, { prepStep: "stop", prepStepAt: pass.deps.now() })
        return
      }
      if (r.reason instanceof LeaseLost) return
      console.error(`[vdi-reconciler] shutdown of desktop ${d.id} (VMID ${d.vmid}) failed:`, message(r.reason))
      // A VM that is not there is an answer; a refusal or an error of Proxmox is not.
      if (!overdue(pass, d, r.reason instanceof NoSuchVm)) return
      if (offersRdp(pool)) fail(pass, pool, d, guests, "rdp_stop_timeout")
      else await leaveOn(pass, pool, d, guests, "rdp_stop_timeout")
    },
  })
}
