/**
 * A Windows desktop, prepared for RDP before its first user (roadmap#285).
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
 *   turns RDP on with a certificate of its own, and Windows restarts;
 * - `verify`: once restarted, the name, the certificate, the SID and the
 *   address are asked for at every pass. Once they are stored, the VM is told
 *   to shut down; a stored certificate with this step is a shutdown still to be
 *   asked for;
 * - `stop`: waits for the VM to be stopped, then the desktop is `ready`.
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
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { holdLease, holdsLease, isOurs, LeaseLost, message, safeAudit, schedule, type Guests, type Pass, type PoolRow } from "./reconcilerPass"
import { AGENT_SILENT, type WindowsIdentity } from "./windowsGuest"

/** A pass goes on without the answer of a desktop that takes longer; the next pass gets it. */
export const PREP_ANSWER_CUT_MS = 15_000
/** From the boot to a configured Windows: its first start ends its setup. */
const SETUP_LIMIT_MS = 15 * 60_000
/** From the restart to a complete identity, and from the shutdown to a stopped VM, judged only on an answer. */
const STEP_LIMIT_MS = 5 * 60_000
/** The end of a step whose questions all went unanswered: Proxmox out of reach all along. */
const STEP_HARD_LIMIT_MS = 15 * 60_000
/** Questions in a row, answered or not, before a step may end on its limit. */
const MIN_LOOKS = 3
/** Longer than this between two passes, and the count starts again. */
const LOOK_GAP_MS = 2 * 60_000
/** But not for ever: passes may always be that far apart. */
const MAX_GAPS = 3
/** An open question protects its desktop for this long: three calls to the agent, each bounded at 150 s, fit in. */
const QUESTION_LIMIT_MS = 8 * 60_000
/** Passes given to a listener that is not up after a `configureRdp` whose answer was lost, before another one. */
const LISTENER_PASSES = 2
/** After this, a `configureRdp` nobody heard of again has ended, and Windows restarted. */
const QUIET_MS = 3 * 60_000
/** Proxmox forces a VM off this long after a shutdown it took, even one whose answer was lost. */
const SHUTDOWN_LIMIT_MS = 120_000
/**
 * Windows restarts 5 s after `configureRdp` answered. Until then, and while it
 * goes down, a desktop whose name was right already gives a perfect identity;
 * a complete one after the restart takes 30 s at the very least.
 */
export const RESTART_MIN_MS = 45_000
const MAX_STARTS = 3
const MAX_REFUSED_AUDITED = 16

/** A Windows computer name: 15 characters at most, letters, digits and inner dashes, not only digits. */
export const WINDOWS_NAME = /^(?!\d+$)[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$/i

/** Failures of the template, not of one desktop: every other clone would end the same way. */
const TEMPLATE_CODES = ["rdp_not_generalized", "rdp_not_windows"]
const DESKTOP_CODES = ["rdp_boot_failed", "rdp_setup_timeout", "rdp_configure_failed", "rdp_no_address", "rdp_verify_failed", "rdp_stop_timeout"]
const isTemplateError = (code: string | null) => code !== null && TEMPLATE_CODES.includes(code)
/** Is it the code of a failed preparation? */
export const isPrepError = (code: string | null) => isTemplateError(code) || (code !== null && DESKTOP_CODES.includes(code))
/** So many desktops in error, whatever their codes, and the cause is most likely the pool's: no DHCP, wrong networks. */
export const MAX_PREP_ERRORS = 3

/** Details of our own, beside those of windowsGuest.ts. */
const VM_MISSING = "vm_missing"
const OLD_NAME = "old_name"
const NOT_LISTENING = "not_listening"
const NO_ADDRESS = "no_address"
const STILL_RUNNING = "still_running"

/** `configureRdp` found an earlier run still going (the lock of windowsScripts.ts). */
const EARLIER_RUN = /^lock: busy\b/

/** What the reconciler remembers of a desktop in a step. Lost on a restart: a call is made again, a detail is missing. */
export interface PrepMemory {
  /** The step this is about, and since when. */
  key: string
  /** Since when the passes of this process have it without a gap (past MAX_GAPS, gaps do not count), and when the last one did. */
  since: number
  seenAt: number
  /** Questions that ended since the last gap between two passes, and how many gaps were forgiven. */
  looks: number
  gaps: number
  /** Why the last answer was not enough. */
  detail?: string
  /** Addresses refused by the last answer. */
  refused?: string[]
  /** The certificate served before the first `configureRdp`, empty when there was none; not set before that call. */
  before?: string
  /** When `configureRdp` last started. */
  configuredAt?: number
  /** When the last request to shut down ended, whatever its answer. */
  shutdownAt?: number
  /** Over the limit in a pool that stopped offering RDP: nothing more is tried, it is given back. The code says what did not end. */
  leaving?: string
  /** Passes left to the listener to come up. */
  patience?: number
  /** The question under way, or whose answer came after its pass had gone on. */
  call?: { key: string; since: number; ended: boolean; answer: Promise<unknown> }
}

/** `waiting`: an answer, but the step is not over. */
type Waiting = { kind: "waiting"; detail?: string; refused?: string[] }
type ConfigureAnswer = Waiting | { kind: "failed"; code: string; detail?: string } | { kind: "configured" } | { kind: "idle" }
type VerifyAnswer = Waiting | { kind: "verified"; machineSid: string; fingerprint: string; address: string }
type StopAnswer = Waiting | { kind: "stopped" }

/** What a desktop that starts the steps is written with. */
export const bootStep = (now: Date) => ({ state: "provisioning", prepStep: "boot", prepStepAt: now, attempts: 0, error: null })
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
  return (await needsPreparation(pool, d)) ? bootStep(pass.now) : { state: "ready", error: null }
}

/**
 * Why nothing more is cloned or booted in the pool, or null: a desktop that
 * failed because of its template, or MAX_PREP_ERRORS that failed for any reason
 * (then the most recent one). From before or found in this pass. The pool goes
 * on once these desktops are deleted; those past their boot always do.
 */
export function prepBlock(pass: Pass, pool: PoolRow): string | null {
  if (!offersRdp(pool)) return null
  const failed: { code: string; at: number }[] = []
  for (const d of pool.desktops) {
    if (d.state === "error") {
      if (isPrepError(d.error)) failed.push({ code: d.error!, at: d.updatedAt.getTime() })
    } else if (pass.prepFailed.has(d.id)) failed.push({ code: pass.prepFailed.get(d.id)!, at: Number.MAX_SAFE_INTEGER })
  }
  failed.sort((a, b) => b.at - a.at)
  const ofTemplate = failed.find(f => isTemplateError(f.code))
  return ofTemplate?.code ?? (failed.length >= MAX_PREP_ERRORS ? failed[0].code : null)
}

const steps = (pool: PoolRow) => pool.desktops.filter(d => d.state === "provisioning" && d.prepStep).sort((a, b) => a.vmid - b.vmid)
const nodeOf = (d: VdiDesktop, guests: Guests) => (isOurs(d, guests) ? guests.get(d.vmid)!.node : d.node)

function countByNode(desktops: VdiDesktop[], guests: Guests): Map<string, number> {
  const count = new Map<string, number>()
  for (const d of desktops) count.set(nodeOf(d, guests), (count.get(nodeOf(d, guests)) ?? 0) + 1)
  return count
}

const sinceStep = (pass: Pass, d: VdiDesktop) => pass.deps.now().getTime() - (d.prepStepAt ?? d.updatedAt).getTime()

/** Does the step of `d` end on its limit? `answered`: the question that just ended got a real answer. */
function overdue(pass: Pass, d: VdiDesktop, answered: boolean): boolean {
  const mem = memoryOf(pass, d)
  const limit = d.prepStep === "configure" ? SETUP_LIMIT_MS : STEP_LIMIT_MS
  const late = sinceStep(pass, d) >= (answered ? limit : STEP_HARD_LIMIT_MS)
  if (mem.call && !mem.call.ended) return late && pass.deps.now().getTime() - mem.call.since >= QUESTION_LIMIT_MS
  mem.looks++
  return late && mem.looks >= MIN_LOOKS
}

/** Proxmox answered: no VM of ours under that VMID. */
class NoSuchVm extends Error {}
/** Proxmox did not say where the VM is: nothing was tried on it. */
class NotAsked extends Error {}

/**
 * The desktop where its VM is now, or null when it has none: gone, or the
 * VMID belongs to another VM. The inventory cache may predate the clone:
 * what is not there is asked to Proxmox itself. Throws when it does not answer.
 */
async function located(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<VdiDesktop | null> {
  if (isOurs(d, guests)) return { ...d, node: guests.get(d.vmid)!.node }
  const live = await pass.deps.guestOnPve(pool, d.vmid).catch(e => { throw new NotAsked(message(e)) })
  return live?.name === d.name ? { ...d, node: live.node } : null
}

/**
 * Same, right before a write: behind the lease, and null when the desktop left
 * its step since the pass read it (deleted, most likely): the VM is not ours to
 * touch any more. A VM that is not there is a NoSuchVm.
 */
async function locatedForWrite(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<VdiDesktop | null> {
  await holdLease(pass)
  const vm = await located(pass, pool, d, guests)
  if (!vm) throw new NoSuchVm("no such VM")
  if (!isOurs(d, guests)) await holdLease(pass)
  const still = await prisma.vdiDesktop.count({ where: { id: d.id, state: "provisioning", prepStep: d.prepStep } })
  return still === 1 ? vm : null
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
 * Returns whether it was freed.
 */
async function free(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests | null): Promise<boolean> {
  // A failed /cluster/resources reads as no guest at all.
  if (!guests?.size) return false
  if (isOurs(d, guests)) return advance(d, freed)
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
  if (await advance(d, { state: "error", error: VM_MISSING, prepStep: null, prepStepAt: null })) {
    const why = vm ? "Proxmox has its VM, but the inventory still does not show it" : "its VM is gone, or the VMID belongs to another one"
    console.warn(`[vdi-reconciler] desktop ${d.id} (VMID ${d.vmid}) not given back, ${VM_MISSING}: ${why}`)
  }
  return false
}

function memoryOf(pass: Pass, d: VdiDesktop): PrepMemory {
  const key = `${d.prepStep} ${d.prepStepAt?.getTime()}`
  const known = pass.memory.prep.get(d.id)
  if (known?.key === key) return known
  const now = pass.deps.now().getTime()
  // Another step: only a call still under way matters to it.
  const fresh: PrepMemory = { key, since: now, seenAt: now, looks: 0, gaps: 0, call: known?.call }
  pass.memory.prep.set(d.id, fresh)
  return fresh
}

/** This pass has the desktop: whether one had it lately decides what its looks are worth. */
function noteSeen(pass: Pass, d: VdiDesktop) {
  const mem = memoryOf(pass, d)
  const now = pass.deps.now().getTime()
  // Another process may have had it meanwhile.
  if (now - mem.seenAt > LOOK_GAP_MS && mem.gaps < MAX_GAPS) Object.assign(mem, { since: now, looks: 0, gaps: mem.gaps + 1 })
  mem.seenAt = now
}

/** Forgets the desktops that are in no step any more. */
function sweepMemory(pass: Pass, pools: PoolRow[]) {
  const current = new Set(pools.flatMap(p => steps(p).map(d => d.id)))
  for (const [id, m] of pass.memory.prep) if (!current.has(id) && (!m.call || m.call.ended)) pass.memory.prep.delete(id)
}

/**
 * The answer to `question` about `d`, or null when there is none yet: it
 * failed, or took longer than a pass waits. A question still open is not asked
 * again: this pass, or a later one, takes the answer when it comes.
 */
function ask<T>(pass: Pass, d: VdiDesktop, question: () => Promise<T>): Promise<T | null> {
  const mem = memoryOf(pass, d)
  if (mem.call && mem.call.key !== mem.key) {
    if (!mem.call.ended) return Promise.resolve(null)
    mem.call = undefined
  }
  if (!mem.call) {
    const call = { key: mem.key, since: pass.deps.now().getTime(), ended: false, answer: Promise.resolve<unknown>(null) }
    call.answer = question()
      .catch(e => {
        if (!(e instanceof LeaseLost)) console.error(`[vdi-reconciler] preparation of desktop ${d.id} (VMID ${d.vmid}), no answer:`, message(e))
        return null
      })
      .finally(() => { call.ended = true })
    mem.call = call
  }
  const { answer } = mem.call
  return new Promise(resolve => {
    let cut = false
    const timer = setTimeout(() => { cut = true; resolve(null) }, PREP_ANSWER_CUT_MS)
    void answer.then(value => {
      if (cut) return
      clearTimeout(timer)
      mem.call = undefined
      resolve(value as T | null)
    })
  })
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

const waitingOn = (r: { status: "pending"; detail?: string }): Waiting => ({ kind: "waiting", detail: r.detail })

/**
 * Whether a `configureRdp` whose answer was lost did its work: the desktop has
 * its name, and serves another certificate than before that call. The name alone
 * is no proof: a template that was never generalised may bear it.
 */
const wasConfigured = (mem: PrepMemory, d: VdiDesktop, seen: WindowsIdentity) =>
  mem.before !== undefined && seen.status === "ok" && sameName(seen.computerName, d.name) && seen.certFingerprint !== mem.before

/** Not known to have ended: one of this process, or one from before it, which it never heard of. */
const configurationMayRun = (pass: Pass, mem: PrepMemory) => pass.deps.now().getTime() - Math.max(mem.since, mem.configuredAt ?? 0) < QUIET_MS

async function configure(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<ConfigureAnswer> {
  const mem = memoryOf(pass, d)
  const vm = await located(pass, pool, d, guests)
  if (!vm) return { kind: "waiting", detail: VM_MISSING }
  const state = await pass.deps.windowsState(pool, vm)
  if (state.status === "not_windows") return { kind: "failed", code: "rdp_not_windows" }
  if (state.status === "pending") return waitingOn(state)
  if (!offersRdp(pool)) return configurationMayRun(pass, mem) ? { kind: "waiting" } : { kind: "idle" }

  const seen = await pass.deps.readIdentity(pool, vm)
  if (wasConfigured(mem, d, seen)) return { kind: "configured" }
  // The agent went silent: the certificate of before is not known.
  if (seen.status === "pending" && !seen.detail) return waitingOn(seen)
  // It may be done, with a listener that is not up yet.
  if (seen.status === "pending" && mem.patience) {
    mem.patience--
    return waitingOn(seen)
  }

  let target: VdiDesktop | null
  try {
    target = await locatedForWrite(pass, pool, d, guests)
  } catch (e) {
    if (e instanceof NoSuchVm) return { kind: "waiting", detail: VM_MISSING }
    throw e
  }
  if (!target) return { kind: "waiting" }
  mem.before ??= seen.status === "ok" ? seen.certFingerprint : ""
  mem.configuredAt = pass.deps.now().getTime()
  const done = await pass.deps.configureRdp(pool, target)
  if (done.ok === true) {
    if ("warning" in done) console.warn(`[vdi-reconciler] desktop ${d.id} (VMID ${d.vmid}) configured for RDP, with a warning:`, done.warning)
    return { kind: "configured" }
  }
  // It may have been done all the same, or be under way: the next pass looks.
  if (done.detail === AGENT_SILENT || EARLIER_RUN.test(done.detail)) {
    mem.patience = LISTENER_PASSES
    return { kind: "waiting", detail: done.detail }
  }
  return { kind: "failed", code: "rdp_configure_failed", detail: done.detail }
}

async function verify(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<VerifyAnswer> {
  const vm = await located(pass, pool, d, guests)
  if (!vm) return { kind: "waiting", detail: VM_MISSING }
  const seen = await pass.deps.readIdentity(pool, vm)
  if (seen.status === "pending") return waitingOn(seen)
  // Not restarted yet.
  if (!sameName(seen.computerName, d.name)) return { kind: "waiting", detail: OLD_NAME }
  if (!seen.rdpListening) return { kind: "waiting", detail: NOT_LISTENING }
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
 * change. No PVE write is made here, only `configureRdp` in the guest.
 * `guests` is null when the inventory cannot be read: nothing is asked then, and
 * nobody is judged.
 */
export async function readPrepSteps(pass: Pass, pools: { pool: PoolRow; guests: Guests | null }[]) {
  sweepMemory(pass, pools.map(p => p.pool))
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
      } else if (d.prepStep === "verify" && !d.rdpCertFingerprint && sinceStep(pass, d) >= RESTART_MIN_MS) {
        look(d, verify, verifyAnswered)
      } else if (d.prepStep === "stop") {
        look(d, stopped, stopAnswered)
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
  if (r?.detail) Object.assign(mem, { detail: r.detail, refused: r.refused })
  if (!overdue(pass, d, r !== null)) return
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
  if (r?.kind === "configured") await advance(d, { prepStep: "verify", prepStepAt: pass.deps.now() })
  else if (r?.kind === "idle" || (r?.kind === "failed" && !offersRdp(pool))) await shutDown(pass, pool, d, guests)
  else if (r?.kind === "failed") fail(pass, pool, d, guests, r.code, r.detail ? { detail: r.detail } : {})
  else await notYet(pass, pool, d, guests, r, () => "rdp_setup_timeout")
}

/** Did a Windows that has restarted answer? A script that ran there and failed says so too. */
const isBack = (r: VerifyAnswer) => r.kind === "verified" || (r.detail !== undefined && r.detail !== OLD_NAME && r.detail !== VM_MISSING)

async function verifyAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: VerifyAnswer | null) {
  if (r && !offersRdp(pool) && isBack(r)) return shutDown(pass, pool, d, guests)
  if (r?.kind !== "verified") return notYet(pass, pool, d, guests, r, mem => (mem.detail === NO_ADDRESS ? "rdp_no_address" : "rdp_verify_failed"))
  const { fingerprint, machineSid, address } = r
  const other = await prisma.vdiDesktop.findFirst({
    where: { poolId: pool.id, id: { not: d.id }, OR: [{ machineSid }, { rdpCertFingerprint: fingerprint }] }, select: { id: true }, orderBy: { id: "asc" },
  })
  if (other) return fail(pass, pool, d, guests, "rdp_not_generalized", { fingerprint, machineSid, otherDesktopId: other.id })
  if (!(await advance(d, { rdpCertFingerprint: fingerprint, machineSid, prepStepAt: pass.deps.now() }, { rdpCertFingerprint: null }))) return
  await safeAudit(pass, {
    action: "vdi.desktop.prepare", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name,
    tenantId: pool.tenantId, details: { poolId: pool.id, vmid: d.vmid, fingerprint, machineSid, address },
  })
}

async function stopAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: StopAnswer | null) {
  if (r?.kind !== "stopped") return notYet(pass, pool, d, guests, r, () => "rdp_stop_timeout")
  // Shut down unprepared while the pool did not offer RDP: if it does again, everything starts over.
  if (d.rdpCertFingerprint || !offersRdp(pool)) await free(pass, pool, d, guests)
  else await advance(d, bootStep(pass.deps.now()))
}

/** Force the VM off, once, then mark the desktop. Not scheduled, or the lease lost: the next pass finds the same failure. */
function fail(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, code: string, details: Record<string, unknown> = {}) {
  const step = d.prepStep
  pass.prepFailed.set(d.id, code)
  schedule(pass, {
    pool,
    node: nodeOf(d, guests),
    run: async () => {
      const vm = await locatedForWrite(pass, pool, d, guests)
      if (vm) await pass.deps.stopDesktop(pool, vm)
    },
    done: async r => {
      if (r.status === "rejected") {
        if (r.reason instanceof LeaseLost) return
        if (!(r.reason instanceof NoSuchVm)) console.error(`[vdi-reconciler] stop of desktop ${d.id} after ${code} failed:`, message(r.reason))
      }
      if (!(await advance(d, { state: "error", error: code, prepStep: null, prepStepAt: null }))) return
      pass.report.failed++
      console.error(`[vdi-reconciler] preparation of desktop ${d.id} (VMID ${d.vmid}) failed in ${step}: ${code}`, details.detail ?? "")
      await safeAudit(pass, {
        action: "vdi.desktop.provision", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name,
        tenantId: pool.tenantId, status: "failure", errorMessage: code, details: { poolId: pool.id, vmid: d.vmid, step, ...details },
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
  const waiting = booting.filter(x => x.attempts < MAX_STARTS)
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
