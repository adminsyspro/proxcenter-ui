/**
 * The rules of a pool of desktops once a user has left (roadmap#285), applied by the
 * passes of the reconciler. The delays count from the end of the last session, which is
 * in the database: a ProxCenter that was stopped meanwhile applies them when it is back,
 * once, and a rule that changes counts from the same moment.
 *
 * - sign out a user who left their session open for longer than the pool allows;
 * - shut down a desktop once nobody is signed in any more, by the rule above or because
 *   its user signed out. Never on a cut alone. Windows says nothing of a sign-out: it is
 *   asked, less and less often. A desktop that does not answer is left on, and says so;
 * - start again those of a pool that keeps them on, at the pace of the pool, as long as
 *   the running VMs of the node fit in its memory.
 *
 * What ProxCenter knows of a session is not enough to end it: when the portal cannot reach
 * it, a session is lost here while its user works. The desktop is asked first, and somebody
 * who has it on screen is left alone; the delay counts again from when they were last seen.
 *
 * `closingAt` is taken before anything is done to a desktop, by one process, and only
 * while no session is open nor asked for; no session opens while it is there (sessionState.ts). Its
 * user, back at that very second, waits for the end of it, then opens as usual.
 *
 * Only a desktop that somebody has, or that is ready: never one being prepared,
 * replaced or deleted. For the servers of applications: signOutCut in appsServers.ts.
 */
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { inAgentTurn } from "./agentTurns"
import { isApps } from "./appsPool"
import { isPrepared } from "./assign"
import { isClosing, ruleStep, type RuleStep } from "./poolRules"
import { locatedForWrite, nodeOf, offersRdp } from "./rdpSteps"
import { holdLease, isOurs, LeaseLost, message, safeAudit, schedule, type Guests, type Pass, type PoolRow } from "./reconcilerPass"
import { claimClosing } from "./sessionState"

/** Before another try of a start, or of a sign-out or a shutdown that failed. */
const START_AGAIN_MS = 5 * 60_000
const TRY_AGAIN_MS = 2 * 60_000
/** Between two questions to a desktop its user may have signed out of: a quarter of the time since they left, within these. */
const LOOK_AGAIN_MS = { min: 25_000, max: 15 * 60_000 }
/** A desktop is silent for a moment while it restarts, and takes its time to go off: said after this. */
const TOLD_AFTER_MS = 3 * 60_000
/** A system that has just started may be waiting for its user, who restarted it. */
const JUST_STARTED_MS = 5 * 60_000
/** Questions to the desktops of a pool on one node, per pass: the rest of the pool has its turn too. */
const MAX_LOOKS = 8
/** Memory of a node that is never promised to desktops: the node itself needs some. */
const kept = (total: number) => Math.max(2 ** 30, total * 0.05)
const TURN_LIMIT_MS = 5 * 60_000

/** Lost on a restart: only delays. */
export interface RuleMemory {
  startedAt?: number
  /** The end of session that the rest is about. */
  left?: number
  tried?: { step: RuleStep; at: number }
  /** Since when what is asked of it cannot be done. */
  troubleSince?: number
  /** Its shutdown is in the journal, asked once or more. */
  shutdownTold?: boolean
  /** Somebody had it on screen, although no session is open here. */
  connected?: boolean
}

/** `connected`: somebody has the desktop on screen, nothing was done. `silent`: it did not answer; nothing may be concluded from it. */
export type SignOutAnswer = "signed_out" | "still_there" | "connected" | "silent"

const nameOf = (d: VdiDesktop) => `desktop ${d.id} (VMID ${d.vmid})`
const clock = (pass: Pass) => pass.deps.now().getTime()

function memoryOf(pass: Pass, d: VdiDesktop): RuleMemory {
  const known = pass.memory.rules.get(d.id)
  const left = d.lastSessionEndAt?.getTime()
  if (known && known.left === left) return known
  const fresh: RuleMemory = { startedAt: known?.startedAt, left }
  pass.memory.rules.set(d.id, fresh)
  return fresh
}

function isDue(pass: Pass, d: VdiDesktop, step: RuleStep): boolean {
  const { tried } = memoryOf(pass, d)
  // A question never holds up the sign-out whose time has come.
  const since = tried?.step === step ? pass.now.getTime() - tried.at : Infinity
  if (step === "sign_out") return since >= TRY_AGAIN_MS
  const left = pass.now.getTime() - d.lastSessionEndAt!.getTime()
  return since >= Math.min(LOOK_AGAIN_MS.max, Math.max(LOOK_AGAIN_MS.min, left / 4))
}

/** Written while the end of session it is about is still the last one. */
const note = (d: VdiDesktop, data: Prisma.VdiDesktopUncheckedUpdateManyInput, still: Prisma.VdiDesktopWhereInput = {}) =>
  prisma.vdiDesktop.updateMany({ where: { id: d.id, state: "assigned", lastSessionEndAt: d.lastSessionEndAt, ...still }, data })

type Trouble = "agent_silent" | "not_signed_out" | "not_shut_down"

async function trouble(pass: Pass, d: VdiDesktop, mem: RuleMemory, code: Trouble) {
  mem.troubleSince ??= clock(pass)
  if (d.ruleError === code || clock(pass) - mem.troubleSince < TOLD_AFTER_MS) return
  await note(d, { ruleError: code })
  console.warn(`[vdi-reconciler] the rules of its pool are not applied to ${nameOf(d)}: ${code}`)
}

async function noTrouble(d: VdiDesktop, mem: RuleMemory) {
  mem.troubleSince = undefined
  if (d.ruleError !== null) await note(d, { ruleError: null })
}

/** Its VM is off: there is nothing left to ask of it. */
const isOff = (d: VdiDesktop) => note(d, { signedOutAt: d.lastSessionEndAt, shutDownAt: d.lastSessionEndAt, closingAt: null, ruleError: null })

/** Somebody has the desktop on screen: as good as a session that ends now. */
async function stillThere(pass: Pass, d: VdiDesktop, mem: RuleMemory) {
  const now = pass.deps.now()
  if (!mem.connected) console.warn(`[vdi-reconciler] ${nameOf(d)}: no session is open here, but its user is connected to it. It is left alone.`)
  if ((await note(d, { lastSessionEndAt: now, ruleError: null })).count > 0) Object.assign(mem, { connected: true, troubleSince: undefined, left: now.getTime() })
}

/** One of the steps above, and the shutdown right after a sign-out. */
async function apply(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, step: RuleStep, mem: RuleMemory): Promise<void> {
  const left = d.lastSessionEndAt
  // The rule as well: the administrator may have changed it since the pass read it.
  const { signOutMinutes, powerPolicy } = pool
  const still = { state: "assigned", lastSessionEndAt: left, pool: { signOutMinutes, powerPolicy, deletingAt: null } }
  const vm = await locatedForWrite(pass, pool, d, guests, still)
  if (!vm) return
  // Off already: nobody is signed in, whoever turned it off.
  if (await pass.deps.desktopStopped(pool, vm)) {
    await isOff(d)
    return
  }
  const inTurn = <T>(work: () => Promise<T>) => inAgentTurn(d.id, AbortSignal.timeout(TURN_LIMIT_MS), work)
  const seen = await inTurn(() => pass.deps.lookAtDesktop(pool, vm))
  if (seen === null) return trouble(pass, d, mem, "agent_silent")
  if (seen.connected) return stillThere(pass, d, mem)
  mem.connected = false
  const goesOff = powerPolicy === "off_after_sign_out"
  const justStarted = seen.upForMs < JUST_STARTED_MS
  const signsOut = step === "sign_out" && seen.signedIn
  if (step !== "sign_out" && (!goesOff || seen.signedIn || justStarted)) return noTrouble(d, mem)

  await holdLease(pass)
  let mine = pass.deps.now()
  if (!(await claimClosing(d.id, still, mine))) return
  /** False when it took so long that somebody else may have it. */
  const stillMine = async () => {
    const again = pass.deps.now()
    if ((await note(d, { closingAt: again }, { closingAt: mine })).count === 0) return false
    mine = again
    return true
  }
  let closing = false
  try {
    if (signsOut) {
      const answer = await inTurn(async () => (await stillMine()) ? pass.deps.signOutDesktop(pool, vm) : null).catch(async e => {
        await trouble(pass, d, mem, "not_signed_out")
        throw e
      })
      if (answer === null) return
      if (answer === "silent") return await trouble(pass, d, mem, "agent_silent")
      if (answer === "connected") return await stillThere(pass, d, mem)
      if (answer === "still_there") {
        await trouble(pass, d, mem, "not_signed_out")
        throw new Error("its session is still open")
      }
      await noTrouble(d, mem)
      await audited(pass, pool, d, "logoff")
    }
    await note(d, { signedOutAt: left })
    if (!goesOff || (justStarted && !signsOut)) return await noTrouble(d, mem)
    await holdLease(pass)
    if (!(await stillMine())) return
    // It stays taken until the VM is seen off, or for CLOSING_LIMIT_MS: an answer that is lost may have shut it down.
    closing = true
    // Proxmox takes the request, which may still fail, as during a backup: asked again until the VM is off (releaseOff).
    await pass.deps.askShutdown(pool, vm)
    mem.tried = { step: "shut_down", at: clock(pass) }
    if (!mem.shutdownTold) await audited(pass, pool, d, "shutdown")
    mem.shutdownTold = true
    await trouble(pass, d, mem, "not_shut_down")
  } finally {
    if (!closing) await prisma.vdiDesktop.updateMany({ where: { id: d.id, closingAt: mine }, data: { closingAt: null } })
  }
}

const audited = (pass: Pass, pool: VdiPool, d: VdiDesktop, action: "logoff" | "shutdown") => safeAudit(pass, {
  action: "vdi.desktop.power", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name, tenantId: pool.tenantId,
  details: { poolId: pool.id, vmid: d.vmid, action, byRule: true, vdiUserId: d.assignedVdiUserId },
})

/** What is to be done now, the questions last: the longest since the last one first. */
function dueSteps(pass: Pass, pool: PoolRow, guests: Guests) {
  const due: { d: VdiDesktop; step: RuleStep }[] = []
  for (const d of pool.desktops) {
    if (!isPrepared(d) || !isOurs(d, guests)) continue
    // One whose user was still connected is asked until they have left.
    const step = ruleStep(pool, d, pass.now.getTime()) ?? (d.state === "assigned" && memoryOf(pass, d).connected ? "look" : null)
    if (step && !isClosing(d, pass.now.getTime()) && isDue(pass, d, step)) due.push({ d, step })
  }
  const askedAt = ({ d }: { d: VdiDesktop }) => memoryOf(pass, d).tried?.at ?? 0
  const looks = due.filter(x => x.step === "look").sort((a, b) => askedAt(a) - askedAt(b))
  return [...due.filter(x => x.step !== "look"), ...looks.slice(0, MAX_LOOKS)]
}

/** Nothing is asked of them any more: what could not be done is not to be told either. */
async function forgetErrors(pass: Pass, pool: PoolRow) {
  const ids = pool.desktops.filter(d => d.ruleError !== null && !ruleStep(pool, d, pass.now.getTime())).map(d => d.id)
  if (ids.length > 0) await prisma.vdiDesktop.updateMany({ where: { id: { in: ids } }, data: { ruleError: null } })
}

function scheduleSteps(pass: Pass, pool: PoolRow, guests: Guests) {
  for (const { d, step } of dueSteps(pass, pool, guests)) {
    const mem = memoryOf(pass, d)
    schedule(pass, {
      pool,
      about: d.id,
      node: nodeOf(d, guests),
      run: async () => {
        // Here, not when it is queued: one the pass had no time for was not tried.
        mem.tried = { step, at: clock(pass) }
        await apply(pass, pool, d, guests, step, mem)
      },
      done: async r => {
        if (r.status === "rejected" && !(r.reason instanceof LeaseLost)) console.error(`[vdi-reconciler] ${nameOf(d)}, rule ${step} not applied: ${message(r.reason)}`)
      },
    })
  }
}

/** A shutdown that has ended is not waited for any longer. Proxmox says it, not the inventory, which may be late. */
async function releaseOff(pass: Pass, pool: PoolRow, guests: Guests) {
  await Promise.all(pool.desktops.filter(d => d.closingAt !== null).map(async d => {
    const off = await pass.deps.desktopStopped(pool, { vmid: d.vmid, node: nodeOf(d, guests), name: d.name }).catch(() => false)
    if (!off && isClosing(d, pass.now.getTime())) return
    if (off && pool.powerPolicy === "off_after_sign_out" && (await isOff(d)).count > 0) d.signedOutAt = d.shutDownAt = d.lastSessionEndAt
    await prisma.vdiDesktop.updateMany({ where: { id: d.id, closingAt: d.closingAt }, data: { closingAt: null } })
    d.closingAt = null
  }))
}

/** The memory the running VMs of a node may take, and what containers use. */
function committed(guests: Guests, node: string): number {
  let sum = 0
  for (const g of guests.values()) if (g.node === node && g.status === "running") sum += (g.type === "lxc" ? g.mem : g.maxmem) ?? 0
  return sum
}

async function scheduleStarts(pass: Pass, pool: PoolRow, guests: Guests) {
  const off = pool.desktops.filter(d => {
    if (d.state !== "ready" && d.state !== "assigned") return false
    if (!isPrepared(d) || !isOurs(d, guests) || guests.get(d.vmid)?.status !== "stopped" || isClosing(d, pass.now.getTime())) return false
    return pass.now.getTime() - (memoryOf(pass, d).startedAt ?? 0) >= START_AGAIN_MS
  })
  if (off.length === 0) return
  if (!pass.nodeMemory.has(pool.connectionId)) {
    pass.nodeMemory.set(pool.connectionId, await pass.deps.nodeMemory(pool).catch(e => {
      console.error("[vdi-reconciler] the memory of the nodes cannot be read, no desktop is kept on:", message(e))
      return new Map<string, number>()
    }))
  }
  // Those of the users first.
  for (const d of off.sort((a, b) => Number(b.state === "assigned") - Number(a.state === "assigned") || a.vmid - b.vmid)) {
    const node = nodeOf(d, guests)
    const total = pass.nodeMemory.get(pool.connectionId)!.get(node)
    if (total === undefined) continue
    const key = `${pool.connectionId}/${node}`
    const taken = (pass.startedMemory.get(key) ?? 0) + (guests.get(d.vmid)?.maxmem ?? 0)
    if (committed(guests, node) + taken > total - kept(total)) {
      pass.memoryShort.add(pool.id)
      continue
    }
    const scheduled = schedule(pass, {
      pool,
      about: d.id,
      node,
      run: async () => {
        memoryOf(pass, d).startedAt = clock(pass)
        const vm = await locatedForWrite(pass, pool, d, guests, { state: d.state, pool: { enabled: true, powerPolicy: "always_on", deletingAt: null } })
        if (vm) await pass.deps.startDesktop(pool, vm)
      },
      done: async r => {
        if (r.status === "rejected" && !(r.reason instanceof LeaseLost)) console.error(`[vdi-reconciler] ${nameOf(d)} found off and not started: ${message(r.reason)}`)
      },
    })
    if (!scheduled) continue
    pass.startedMemory.set(key, taken)
  }
}

/** What the rules of the pool ask for now, in the queue of the pass. A paused pool starts nothing; its delays hold. */
export async function scheduleSessionRules(pass: Pass, pool: PoolRow, guests: Guests | null): Promise<void> {
  if (!guests || isApps(pool) || pool.deletingAt || !offersRdp(pool) || pass.leaseLost) return
  await releaseOff(pass, pool, guests)
  await forgetErrors(pass, pool)
  scheduleSteps(pass, pool, guests)
  if (pool.enabled && pool.powerPolicy === "always_on") await scheduleStarts(pass, pool, guests)
}

/** Forgets the desktops that are gone. */
export function sweepRules(pass: Pass, pools: PoolRow[]) {
  const there = new Set(pools.flatMap(p => p.desktops.map(d => d.id)))
  for (const id of pass.memory.rules.keys()) if (!there.has(id)) pass.memory.rules.delete(id)
}
