/**
 * The servers of the pools of applications, once they are ready (roadmap#285).
 * rdpSteps.ts prepares them and leaves them on. From then on, a pass:
 *
 * - looks at each one once a minute: who is on it and how it stands. The answer is
 *   kept with its time; without one, what was known stays, and says since when it is
 *   old. In a paused pool and in maintenance too: an administrator waits there for
 *   people to leave;
 * - gives the licence server of the pool to those that have another, once. Only
 *   right after a look that found the role in service: `prepareAppsServer` would
 *   otherwise install it, and restart Windows under people. What the domain imposes
 *   afterwards wins, and is only shown;
 * - gives the applications of the pool to those that do not have them as they are now
 *   (appPublish.ts), right after such a look too, also in a paused pool and in maintenance;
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
import { enabledApps, publishDue, publishTo } from "./appPublish"
import { isApps } from "./appsPool"
import { located, locatedForWrite, nodeOf } from "./rdpSteps"
import { holdsLease, isOurs, LeaseLost, message, schedule, type Guests, type Pass, type PoolRow } from "./reconcilerPass"
import { askOnce, questionOpen, stepMemory, sweepSteps, type StepMemory } from "./stepLooks"
import type { ServerInfo } from "./windowsGuest"

/** Once a minute, less what the timer of the passes may be early by. */
const LOOK_EVERY_MS = 60_000 - 5_000
/** Before another try, of a start whatever became of it, or of a licence server or applications that were not written. */
const AGAIN_AFTER_MS = 5 * 60_000
/** For the turn and the question in it, which has a limit of its own. */
const TURN_LIMIT_MS = 5 * 60_000

/** What the reconciler remembers of a ready server. Lost on a restart: it is looked at, or started, sooner. */
export interface ServerMemory extends StepMemory {
  lookedAt?: number
  /** Why the last look taught nothing, when Windows said it. */
  why?: string
  startedAt?: number
  /** When its licence server could not be written. */
  notWrittenAt?: number
  /** When its applications could not be. */
  notPublishedAt?: number
}

/** `licenseServer`: the one written after this look, if one was. */
type Look = { info: ServerInfo; at: Date; licenseServer?: string | null }

const readyServers = (pool: PoolRow) => (isApps(pool) ? pool.desktops.filter(d => d.state === "ready") : [])
const memoryOf = (pass: Pass, d: VdiDesktop): ServerMemory => stepMemory(pass.memory.servers, d.id, "ready", pass.now.getTime())
const since = (pass: Pass, at: number | undefined) => pass.deps.now().getTime() - (at ?? 0)
const nameOf = (d: VdiDesktop) => `server ${d.id} (VMID ${d.vmid})`
const inTurn = <T>(d: VdiDesktop, work: () => Promise<T>) => inAgentTurn(d.id, AbortSignal.timeout(TURN_LIMIT_MS), work)

/** Null when the server says nothing, or has no VM. */
async function look(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, mem: ServerMemory): Promise<Look | null> {
  const seen = await inTurn(d, async () => {
    const vm = await located(pass, pool, d, guests)
    return vm && pass.deps.readServer(pool, vm)
  })
  const why = seen?.status === "pending" ? seen.detail : undefined
  // Said once: what was known would otherwise get old without a reason. A silent agent has none to give.
  if (why && why !== mem.why) console.warn(`[vdi-reconciler] ${nameOf(d)} not looked at:`, why)
  mem.why = why
  if (seen?.status !== "ok") return null
  const found: Look = { info: seen.info, at: pass.deps.now() }
  if (!seen.info.roleInService) return found
  if (d.licenseServer !== pool.licenseServer && since(pass, mem.notWrittenAt) >= AGAIN_AFTER_MS && (await writeLicenseServer(pass, pool, d, guests, mem))) {
    found.licenseServer = pool.licenseServer
  }
  await publish(pass, pool, d, guests, mem)
  return found
}

/** Whether it was written. A failure is said, and never loses the look before it. */
async function writeLicenseServer(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, mem: ServerMemory): Promise<boolean> {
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
  console.error(`[vdi-reconciler] licence server of ${nameOf(d)} not written:`, why)
  return false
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
 * Only while it is still ready: a deletion wins. Nor over a later look: this one may have waited
 * for a pass for as long as another ProxCenter had the lease.
 */
async function record(d: VdiDesktop, { info, at, licenseServer }: Look) {
  const data = { serverInfo: info as unknown as Prisma.InputJsonObject, serverSeenAt: at, ...(licenseServer !== undefined && { licenseServer }) }
  await prisma.vdiDesktop.updateMany({ where: { id: d.id, state: "ready", OR: [{ serverSeenAt: null }, { serverSeenAt: { lt: at } }] }, data })
}

/** Is the VM of the server there to be asked? One the inventory does not list yet may be. */
function mayAnswer(d: VdiDesktop, guests: Guests): boolean {
  const shown = guests.get(d.vmid)
  return !shown || (isOurs(d, guests) && shown.status === "running")
}

/** The looks that are due, all at once. `guests` is null when the inventory cannot be read: nothing is asked then. */
export async function lookAtServers(pass: Pass, pools: { pool: PoolRow; guests: Guests | null }[]): Promise<void> {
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
        if (r.status === "rejected" && !(r.reason instanceof LeaseLost)) console.error(`[vdi-reconciler] ${nameOf(d)} found off and not started:`, message(r.reason))
      },
    })
  }
}
