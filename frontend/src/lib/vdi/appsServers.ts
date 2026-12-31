/**
 * The servers of the pools of applications, once they are ready (roadmap#285).
 * rdpSteps.ts prepares them and leaves them on. From then on, a pass:
 *
 * - looks at each one once a minute: who is on it and how it stands. The answer is
 *   kept with its time; without one, what was known stays, and says since when it is
 *   old. In a paused pool and in maintenance too: an administrator waits there for
 *   people to leave;
 * - signs out the people who left their session for longer than the pool allows, after a look
 *   that found one. In a paused pool and in maintenance too: its delays hold there;
 * - gives the licence server and the delay of the pool to those that have others, once. Only
 *   right after a look that found the role in service: `prepareAppsServer` would
 *   otherwise install it, and restart Windows under people. What the domain imposes
 *   afterwards wins, and is only shown;
 * - gives the applications of the pool to those that do not have them as they are now
 *   (appPublish.ts), right after such a look too, also in a paused pool and in maintenance;
 * - takes out the accounts that have no right on the pool any more (appAccounts.ts), after
 *   a look too: a server that says nothing is left alone, and so is a paused pool;
 * - frees the places of the people a look no longer shows, and the reservations that opened
 *   nothing (appPlaces.ts);
 * - starts those the inventory shows off, through the capped queue. Not in
 *   maintenance, nor in a paused pool.
 *
 * None of this makes a server anything else than `ready`, and all of it gives way to a
 * deletion. A question is asked in the turn of the server (agentTurns.ts), since the
 * actions of an administrator use the same agent, and one at a time: a pass waits for
 * an answer as for those of the steps, once, and a later one takes it.
 */
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { inAgentTurn } from "./agentTurns"
import { accountsToTakeOut, takeOut, type Ask } from "./appAccounts"
import { freeUnused, settlePlaces } from "./appPlaces"
import { enabledApps, publishDue, publishTo } from "./appPublish"
import { isApps } from "./appsPool"
import { databaseNow } from "./databaseClock"
import { delayMs, writtenSettings, type WrittenSettings } from "./poolRules"
import { located, locatedForWrite, nodeOf } from "./rdpSteps"
import { holdsLease, isOurs, LeaseLost, message, safeAudit, schedule, type Guests, type Pass, type PoolRow } from "./reconcilerPass"
import { askOnce, questionOpen, stepMemory, sweepSteps, type StepMemory } from "./stepLooks"
import type { ServerInfo } from "./windowsGuest"

/** Once a minute, less what the timer of the passes may be early by. */
const LOOK_EVERY_MS = 60_000 - 5_000
/** Before another try, of a start whatever became of it, or of settings, applications or accounts that were not written, or of sessions that were not closed. */
const AGAIN_AFTER_MS = 5 * 60_000
/** For the turn and the question in it, which has a limit of its own. */
const TURN_LIMIT_MS = 5 * 60_000

/** What the reconciler remembers of a ready server. Lost on a restart: it is looked at, or started, sooner. */
export interface ServerMemory extends StepMemory {
  lookedAt?: number
  /** Why the last look taught nothing, when Windows said it. */
  why?: string
  startedAt?: number
  /** When its settings could not be written. */
  notWrittenAt?: number
  /** When its applications could not be. */
  notPublishedAt?: number
  /** When the sessions left there could not be closed, and those closed after the last look, by SID. */
  notSignedOutAt?: number
  signedOut?: string[]
  /** When its accounts could not be taken out, and when Windows refused some of them, by id. */
  notTakenOutAt?: number
  refusedAt?: Map<string, number>
}

/** `askedAt`: before the question, by the clock of the database. `at`: once it was answered. `written`: the settings of the pool written after this look, if they were. */
type Look = { info: ServerInfo; askedAt: Date; at: Date; written?: WrittenSettings }

const readyServers = (pool: PoolRow) => (isApps(pool) ? pool.desktops.filter(d => d.state === "ready") : [])
const memoryOf = (pass: Pass, d: VdiDesktop): ServerMemory => stepMemory(pass.memory.servers, d.id, "ready", pass.now.getTime())
const since = (pass: Pass, at: number | undefined) => pass.deps.now().getTime() - (at ?? 0)
const nameOf = (d: VdiDesktop) => `server ${d.id} (VMID ${d.vmid})`
const inTurn = <T>(d: VdiDesktop, work: () => Promise<T>) => inAgentTurn(d.id, AbortSignal.timeout(TURN_LIMIT_MS), work)

/** Null when the server says nothing, or has no VM. */
async function look(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, mem: ServerMemory): Promise<Look | null> {
  const seen = await inTurn(d, async () => {
    const vm = await located(pass, pool, d, guests)
    return vm && { askedAt: await databaseNow(), ...(await pass.deps.readServer(pool, vm)) }
  })
  const why = seen?.status === "pending" ? seen.detail : undefined
  // Said once: what was known would otherwise get old without a reason. A silent agent has none to give.
  if (why && why !== mem.why) console.warn(`[vdi-reconciler] ${nameOf(d)} not looked at:`, why)
  mem.why = why
  if (seen?.status !== "ok") return null
  const found: Look = { info: seen.info, askedAt: seen.askedAt, at: pass.deps.now() }
  if (seen.info.roleInService) {
    const settings = writtenSettings(pool)
    const changed = d.licenseServer !== settings.licenseServer || d.sessionRules !== settings.sessionRules
    if (changed && since(pass, mem.notWrittenAt) >= AGAIN_AFTER_MS && (await writeSettings(pass, pool, d, guests, mem))) found.written = settings
    await publish(pass, pool, d, guests, mem)
  }
  await signOutCut(pass, pool, d, guests, mem, seen)
  await scheduleRemovals(pass, pool, d, guests, mem)
  return found
}

/** Whether it was written. A failure is said, and never loses the look before it. */
async function writeSettings(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, mem: ServerMemory): Promise<boolean> {
  let why: string
  try {
    const done = await inTurn(d, async () => {
      const vm = await locatedForWrite(pass, pool, d, guests, { state: "ready" })
      return vm && pass.deps.prepareAppsServer(pool, vm)
    })
    // Deleted meanwhile.
    if (!done) return false
    if (done.ok === true && done.state === "ready") return true
    why = done.ok === true ? done.state : done.detail
  } catch (e) {
    if (e instanceof LeaseLost) return false
    why = message(e)
  }
  mem.notWrittenAt = pass.deps.now().getTime()
  console.error(`[vdi-reconciler] settings of ${nameOf(d)} not written: ${why}`)
  return false
}

/**
 * Signs out the people who left their session for longer than the pool allows, but those
 * ProxCenter has just given a place: they are on their way. A failure is said, and never
 * loses the look before it. Windows takes its time to end a session: it is told once.
 */
async function signOutCut(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, mem: ServerMemory, { info, cutForMs }: { info: ServerInfo; cutForMs: number | null }): Promise<void> {
  const { signOutMinutes } = pool
  const told = mem.signedOut ?? []
  mem.signedOut = []
  if (signOutMinutes === null || cutForMs === null || cutForMs < delayMs(signOutMinutes) || since(pass, mem.notSignedOutAt) < AGAIN_AFTER_MS) return
  let why: string
  try {
    const done = await inTurn(d, async () => {
      const vm = await locatedForWrite(pass, pool, d, guests, { state: "ready", pool: { signOutMinutes, deletingAt: null } })
      if (!vm) return null
      const coming = await prisma.vdiServerAccount.findMany({ where: { desktopId: d.id, heldUntil: { gt: await databaseNow() } }, select: { sid: true } })
      return pass.deps.signOutCutSessions(pool, vm, { afterMs: delayMs(signOutMinutes), except: coming.map(a => a.sid) })
    })
    // Deleted, or the rule changed, meanwhile.
    if (!done) return
    if (done.ok === true) {
      mem.signedOut = done.closed
      for (const sid of done.closed.filter(s => !told.includes(s))) {
        await safeAudit(pass, {
          action: "vdi.server.session_close", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name, tenantId: pool.tenantId,
          details: { poolId: pool.id, vmid: d.vmid, sid, account: info.sessions.find(s => s.sid === sid)?.account ?? null, byRule: true },
        })
      }
      return
    }
    why = done.detail
  } catch (e) {
    if (e instanceof LeaseLost) return
    why = message(e)
  }
  mem.notSignedOutAt = pass.deps.now().getTime()
  console.error(`[vdi-reconciler] sessions left on ${nameOf(d)} not closed: ${why}`)
}

/** The applications of the pool, when they are due. A failure is said, and never loses the look before it. */
async function publish(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, mem: ServerMemory): Promise<void> {
  if (since(pass, mem.notPublishedAt) < AGAIN_AFTER_MS) return
  try {
    if (!publishDue(d, await enabledApps(pool.id), pass.deps.now())) return
    await inTurn(d, async () => {
      const vm = await locatedForWrite(pass, pool, d, guests, { state: "ready" })
      if (vm) await publishTo(pool, vm, (apps, revision) => pass.deps.publishApps(pool, vm, apps, revision), pass.deps.now)
    })
  } catch (e) {
    if (e instanceof LeaseLost) return
    mem.notPublishedAt = pass.deps.now().getTime()
    console.error(`[vdi-reconciler] applications of ${nameOf(d)} not published:`, message(e))
  }
}

/**
 * Takes out the accounts whose rights are gone, when there are any. A failure is said, and
 * never loses the look before it. One that Windows refuses waits by itself, and is said once.
 */
async function scheduleRemovals(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, mem: ServerMemory): Promise<void> {
  if (!pool.enabled || !pool.domainId || since(pass, mem.notTakenOutAt) < AGAIN_AFTER_MS) return
  const refusedAt = (mem.refusedAt ??= new Map())
  const except = [...refusedAt].filter(([, at]) => since(pass, at) < AGAIN_AFTER_MS).map(([id]) => id)
  try {
    if ((await accountsToTakeOut(pool.id, d.id, except)).length === 0) return
    const { dnsName: domain } = await prisma.vdiDomain.findUniqueOrThrow({ where: { id: pool.domainId }, select: { dnsName: true } })
    await inTurn(d, async () => {
      const reach = async () => {
        const vm = await locatedForWrite(pass, pool, d, guests, { state: "ready", pool: { enabled: true } })
        if (!vm) return null
        const ask: Ask = change => pass.deps.changeServerMembers(pool, vm, { domain, ...change })
        return ask
      }
      const refused = await takeOut({ pool, server: d, except, reach, audit: pass.deps.audit })
      for (const id of refusedAt.keys()) if (!except.includes(id) && !(id in refused)) refusedAt.delete(id)
      for (const [id, code] of Object.entries(refused)) {
        if (!refusedAt.has(id)) console.error(`[vdi-reconciler] account ${id} not taken out of ${nameOf(d)}:`, code)
        refusedAt.set(id, pass.deps.now().getTime())
      }
    })
  } catch (e) {
    if (e instanceof LeaseLost) return
    mem.notTakenOutAt = pass.deps.now().getTime()
    console.error(`[vdi-reconciler] accounts of ${nameOf(d)} not settled:`, message(e))
  }
}

/**
 * Only while it is still ready: a deletion wins. Nor over a later look: this one may have waited
 * for a pass for as long as another ProxCenter had the lease. The places follow what was kept.
 */
async function record(d: VdiDesktop, { info, askedAt, at, written }: Look) {
  const data = { serverInfo: info as unknown as Prisma.InputJsonObject, serverSeenAt: at, ...written }
  const { count } = await prisma.vdiDesktop.updateMany({ where: { id: d.id, state: "ready", OR: [{ serverSeenAt: null }, { serverSeenAt: { lt: at } }] }, data })
  if (count === 1) await settlePlaces(d, info.sessions, askedAt).catch(e => console.error(`[vdi-reconciler] places of ${nameOf(d)} not settled:`, message(e)))
}

/** Is the VM of the server there to be asked? One the inventory does not list yet may be. */
function mayAnswer(d: VdiDesktop, guests: Guests): boolean {
  const shown = guests.get(d.vmid)
  return !shown || (isOurs(d, guests) && shown.status === "running")
}

/** The looks that are due, all at once. `guests` is null when the inventory cannot be read: nothing is asked then. */
export async function lookAtServers(pass: Pass, pools: { pool: PoolRow; guests: Guests | null }[]): Promise<void> {
  await freeUnused().catch(e => console.error("[vdi-reconciler] reservations not freed:", message(e)))
  sweepSteps(pass.memory.servers, new Set(pools.flatMap(p => readyServers(p.pool).map(d => d.id))))
  const looks: Promise<() => Promise<void>>[] = []
  for (const { pool, guests } of pools) {
    if (pool.deletingAt || !guests) continue
    for (const d of readyServers(pool)) {
      const mem = memoryOf(pass, d)
      // A pass waited for it already: the one that finds its answer takes it.
      if (questionOpen(mem)) continue
      if (!mem.call) {
        // From one start of a pass to another: what a pass does before this takes more or less time.
        if (pass.now.getTime() - (mem.lookedAt ?? 0) < LOOK_EVERY_MS || !mayAnswer(d, guests)) continue
        mem.lookedAt = pass.now.getTime()
      }
      looks.push(askOnce(mem, () => pass.deps.now().getTime(), () => look(pass, pool, d, guests, mem), e => {
        console.error(`[vdi-reconciler] ${nameOf(d)} not looked at:`, message(e))
      }).then(found => async () => { if (found) await record(d, found) }))
    }
  }
  for (const apply of await Promise.all(looks)) {
    if (!(await holdsLease(pass))) return
    await apply()
  }
}

/** Starts the ready servers of the pool that are off. */
export async function scheduleServerStarts(pass: Pass, pool: PoolRow, guests: Guests | null): Promise<void> {
  if (!guests || !pool.enabled || pool.deletingAt || pass.leaseLost) return
  for (const d of readyServers(pool)) {
    if (d.maintenanceAt || !isOurs(d, guests) || guests.get(d.vmid)?.status !== "stopped") continue
    const mem = memoryOf(pass, d)
    if (since(pass, mem.startedAt) < AGAIN_AFTER_MS) continue
    schedule(pass, {
      pool,
      about: d.id,
      node: nodeOf(d, guests),
      run: async () => {
        // Here, not when it is queued: a start the pass had no time for was not tried.
        mem.startedAt = pass.deps.now().getTime()
        // An administrator may have changed their mind since the pass read it.
        const vm = await locatedForWrite(pass, pool, d, guests, { state: "ready", maintenanceAt: null, pool: { enabled: true } })
        if (vm) await pass.deps.startDesktop(pool, vm)
      },
      done: async r => {
        if (r.status === "rejected" && !(r.reason instanceof LeaseLost)) console.error(`[vdi-reconciler] ${nameOf(d)} found off and not started: ${message(r.reason)}`)
      },
    })
  }
}
