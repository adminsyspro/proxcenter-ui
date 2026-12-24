/**
 * The SSH host key of a desktop, known before its first user (roadmap#285).
 *
 * A desktop of a pool that offers SSH is booted once after its clone, its host
 * key read through the guest agent while nobody has had it, then it is stopped
 * and becomes `ready`. It stays `provisioning` meanwhile, and goes one step
 * further per pass, because a pass never waits for a guest:
 *
 * - `boot`: waits for a free slot (at most `maxConcurrentPerNode` desktops of
 *   the pool in `read` or `stop` per node, however long that takes), then is
 *   started. Not while the pool is paused, nor while one of its desktops has a
 *   host key error: the template would most likely fail the others the same way.
 *   A VM the inventory shows on (a start that was never recorded) goes first,
 *   and is started like the others, which a VM really on accepts: the inventory
 *   may be late. Only when no start is due for it does it go on as it is. In a
 *   pool that stopped offering SSH the desktop is `ready`;
 * - `read`: the key is asked for at every pass. Once stored, the VM is told to
 *   shut down; a stored key with this step is a shutdown still to be asked for;
 * - `stop`: waits for the VM to be stopped, then the desktop is `ready`.
 *
 * The step is in the database, so another process goes on from there. A
 * failure stops the VM first and marks the desktop in error after, so that a
 * process that dies in between finds the same failure again. That stop is tried
 * once: an admin may start the VM afterwards to look into the template. Every
 * change is conditional on `provisioning` and on the step: a deletion wins.
 */
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import type { HostKeyRead } from "./hostKey"
import { holdLease, isOurs, LeaseLost, message, safeAudit, schedule, type Guests, type Pass, type PoolRow } from "./reconcilerPass"

/** A guest that has not answered a read by then is asked again at the next pass. */
export const HOST_KEY_READ_CUT_MS = 15_000
/** From the boot to the key, and from the shutdown to a stopped VM, judged only on an answer. */
const STEP_LIMIT_MS = 5 * 60_000
/** The end of a step nobody could be asked about: Proxmox out of reach all along. */
const STEP_HARD_LIMIT_MS = 15 * 60_000
const MAX_STARTS = 3

const PENDING: HostKeyRead = { status: "pending" }

/** What a desktop that starts the steps is written with. */
export const bootStep = (now: Date) => ({ state: "provisioning", hostKeyStep: "boot", hostKeyStepAt: now, attempts: 0, error: null })

export const offersSsh = (pool: VdiPool) => pool.protocols.includes("ssh")

/** Must the key of `d`, a desktop with no user, be read before it is handed out? Not once someone had it: the guest is not to be believed any more. */
async function needsKeyRead(pool: VdiPool, d: VdiDesktop): Promise<boolean> {
  if (!offersSsh(pool) || d.sshHostKey || d.assignedVdiUserId || d.lastSessionEndAt) return false
  return (await prisma.vdiSession.count({ where: { desktopId: d.id } })) === 0
}

/** What a desktop whose VM is there and that has no user becomes: free, or on its way to be. */
export async function freeOrBoot(pass: Pass, pool: VdiPool, d: VdiDesktop) {
  return (await needsKeyRead(pool, d)) ? bootStep(pass.now) : { state: "ready", error: null }
}

/**
 * The host key error of a desktop of the pool, from before or found in this
 * pass: its template gives desktops without a usable key, so nothing more is
 * cloned or booted. Only matters for SSH.
 */
export function hostKeyBlock(pass: Pass, pool: PoolRow): string | null {
  if (!offersSsh(pool)) return null
  const inError = pool.desktops.filter(d => d.state === "error" && isHostKeyError(d.error)).sort((a, b) => a.vmid - b.vmid)
  return inError[0]?.error ?? pass.hostKeyFailed.get(pool.id) ?? null
}

export const isHostKeyError = (code: string | null) => !!code?.startsWith("host_key_")

const steps = (pool: PoolRow) => pool.desktops.filter(d => d.state === "provisioning" && d.hostKeyStep).sort((a, b) => a.vmid - b.vmid)
/** For a connection whose inventory cannot be read. */
const NO_GUESTS: Guests = new Map()
const nodeOf = (d: VdiDesktop, guests: Guests) => (isOurs(d, guests) ? guests.get(d.vmid)!.node : d.node)

function countByNode(desktops: VdiDesktop[], guests: Guests): Map<string, number> {
  const count = new Map<string, number>()
  for (const d of desktops) count.set(nodeOf(d, guests), (count.get(nodeOf(d, guests)) ?? 0) + 1)
  return count
}

/** Is the step of `d` over its limit? `answered`: this pass got a real answer about it. */
const overdue = (pass: Pass, d: VdiDesktop, answered: boolean) =>
  pass.deps.now().getTime() - (d.hostKeyStepAt ?? d.updatedAt).getTime() >= (answered ? STEP_LIMIT_MS : STEP_HARD_LIMIT_MS)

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
 * Same, right before a PVE write: behind the lease, and null when the desktop
 * left its step since the pass read it (deleted, most likely): the VM is not
 * ours to touch any more. A VM that is not there is a NoSuchVm.
 */
async function locatedForWrite(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<VdiDesktop | null> {
  await holdLease(pass)
  const vm = await located(pass, pool, d, guests)
  if (!vm) throw new NoSuchVm("no such VM")
  if (!isOurs(d, guests)) await holdLease(pass)
  const still = await prisma.vdiDesktop.count({ where: { id: d.id, state: "provisioning", hostKeyStep: d.hostKeyStep } })
  return still === 1 ? vm : null
}

/** Write `data` if the desktop is still in the step this pass found it in. */
async function advance(d: VdiDesktop, data: Prisma.VdiDesktopUncheckedUpdateManyInput, extra: Prisma.VdiDesktopWhereInput = {}): Promise<boolean> {
  const { count } = await prisma.vdiDesktop.updateMany({ where: { id: d.id, state: "provisioning", hostKeyStep: d.hostKeyStep, ...extra }, data })
  if (count === 1) Object.assign(d, data)
  return count === 1
}

/** The answer of a read, or null when there was none: it failed or took too long, whatever the read does. */
function answerOf<T>(read: () => Promise<T>): Promise<T | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), HOST_KEY_READ_CUT_MS)
    const end = (value: T | null) => { clearTimeout(timer); resolve(value) }
    read().then(end, e => {
      console.error("[vdi-reconciler] host key read failed:", message(e))
      end(null)
    })
  })
}

/**
 * The ready desktops nobody ever had, in a pool that gained SSH: their key is
 * read first after all, but only as many at once as there are free slots, so
 * that the pool keeps desktops to hand out. The others stay `ready` until their
 * turn. One that a user takes meanwhile keeps the trust on first use, audited
 * when the portal pins the key. None goes while the template is known to fail
 * or the pool is paused.
 */
async function sendBack(pass: Pass, pool: PoolRow, guests: Guests) {
  if (!pool.enabled || hostKeyBlock(pass, pool)) return
  const taken = countByNode(steps(pool), guests)
  for (const d of pool.desktops.toSorted((a, b) => a.vmid - b.vmid)) {
    const node = nodeOf(d, guests)
    if (d.state !== "ready" || (taken.get(node) ?? 0) >= pool.maxConcurrentPerNode) continue
    if (!isOurs(d, guests) || !(await needsKeyRead(pool, d))) continue
    const data = bootStep(pass.now)
    // A user may be taking it at this very moment: the claim wins.
    const { count } = await prisma.vdiDesktop.updateMany({
      where: { id: d.id, state: "ready", assignedVdiUserId: null, sshHostKey: null, lastSessionEndAt: null }, data,
    })
    if (count === 0) continue
    Object.assign(d, data)
    taken.set(node, (taken.get(node) ?? 0) + 1)
  }
}

/** The desktops that wait for a boot in a pool that stopped offering SSH: no key to read. */
async function freeBoots(pool: PoolRow) {
  if (offersSsh(pool)) return
  for (const d of steps(pool)) {
    // If SSH comes back, sendBack takes it again.
    if (d.hostKeyStep === "boot") await advance(d, { state: "ready", hostKeyStep: null, hostKeyStepAt: null, attempts: 0, error: null })
  }
}

/**
 * The reads of every desktop in a step, all at once, and what they change. No
 * PVE write is made here. `guests` is null when the inventory cannot be read:
 * nothing is asked then, and only the hard limit counts.
 */
export async function readHostKeySteps(pass: Pass, pools: { pool: PoolRow; guests: Guests | null }[]) {
  const reads: Promise<() => Promise<void>>[] = []
  const live = pools.filter(({ pool }) => !pool.deletingAt)
  for (const { pool, guests } of live) {
    const known = guests ?? NO_GUESTS
    for (const d of steps(pool)) {
      if (d.hostKeyStep === "read" && !d.sshHostKey) {
        const answer = guests ? answerOf(async () => {
          const vm = await located(pass, pool, d, guests)
          return vm ? pass.deps.readHostKey(pool, vm) : PENDING
        }) : Promise.resolve(null)
        reads.push(answer.then(r => () => keyAnswered(pass, pool, d, known, r)))
      } else if (d.hostKeyStep === "stop") {
        const answer = guests ? answerOf(async () => {
          const vm = await located(pass, pool, d, guests)
          return vm !== null && await pass.deps.desktopStopped(pool, vm)
        }) : Promise.resolve(null)
        reads.push(answer.then(stopped => () => stopAnswered(pass, pool, d, known, stopped)))
      }
    }
  }
  // One after the other: of two desktops with the same key, the second must see the first.
  for (const apply of await Promise.all(reads)) await apply()
  // Last: the reads may have freed slots, or found out that the template fails.
  for (const { pool, guests } of live) {
    if (guests) await sendBack(pass, pool, guests)
    await freeBoots(pool)
  }
}

async function keyAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: HostKeyRead | null) {
  if (r?.status === "failed") return fail(pass, pool, d, guests, r.code)
  if (r?.status !== "ok") {
    if (overdue(pass, d, r !== null)) fail(pass, pool, d, guests, "host_key_timeout")
    return
  }
  const { fingerprint } = r
  const other = await prisma.vdiDesktop.findFirst({ where: { poolId: pool.id, id: { not: d.id }, sshHostKey: fingerprint }, select: { id: true }, orderBy: { id: "asc" } })
  if (other) return fail(pass, pool, d, guests, "host_key_shared", { fingerprint, otherDesktopId: other.id })
  if (!(await advance(d, { sshHostKey: fingerprint, sshHostKeySource: "provisioning", hostKeyStepAt: pass.deps.now() }, { sshHostKey: null }))) return
  await safeAudit(pass, {
    action: "vdi.desktop.host_key_pin", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name,
    tenantId: pool.tenantId, details: { desktopId: d.id, poolId: pool.id, vmid: d.vmid, fingerprint, source: "provisioning" },
  })
}

async function stopAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, stopped: boolean | null) {
  if (stopped && d.sshHostKey) {
    await advance(d, { state: "ready", hostKeyStep: null, hostKeyStepAt: null, attempts: 0, error: null }, { sshHostKey: { not: null } })
  } else if (overdue(pass, d, stopped !== null)) {
    fail(pass, pool, d, guests, "host_key_stop_timeout")
  }
}

/** Force the VM off, once, then mark the desktop. Not scheduled, or the lease lost: the next pass finds the same failure. */
function fail(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, code: string, details: Record<string, unknown> = {}) {
  pass.hostKeyFailed.set(pool.id, code)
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
      if (!(await advance(d, { state: "error", error: code, hostKeyStep: null, hostKeyStepAt: null }))) return
      pass.report.failed++
      if (offersSsh(pool)) pass.poolError.set(pool.id, code)
      await safeAudit(pass, {
        action: "vdi.desktop.provision", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name,
        tenantId: pool.tenantId, status: "failure", errorMessage: code, details: { poolId: pool.id, vmid: d.vmid, ...details },
      })
    },
  })
}

/** The starts and shutdowns the steps of the pool call for, through the capped queue. */
export async function scheduleHostKeySteps(pass: Pass, pool: PoolRow, guests: Guests | null) {
  if (pool.deletingAt) return
  const inStep = steps(pool)
  for (const d of inStep.filter(x => x.hostKeyStep === "read" && x.sshHostKey)) {
    if (guests) scheduleShutdown(pass, pool, d, guests)
    else if (overdue(pass, d, false)) fail(pass, pool, d, NO_GUESTS, "host_key_stop_timeout")
  }
  if (!guests) return
  const booting = inStep.filter(d => d.hostKeyStep === "boot")
  for (const d of booting.filter(x => x.attempts >= MAX_STARTS)) fail(pass, pool, d, guests, "host_key_boot_failed")

  const startable = pool.enabled && !hostKeyBlock(pass, pool)
  const busy = countByNode(inStep.filter(d => d.hostKeyStep !== "boot"), guests)
  const shownOn = (d: VdiDesktop) => isOurs(d, guests) && guests.get(d.vmid)!.status === "running"
  const waiting = booting.filter(x => x.attempts < MAX_STARTS)
  for (const d of [...waiting.filter(shownOn), ...waiting.filter(x => !shownOn(x))]) {
    const node = nodeOf(d, guests)
    const n = busy.get(node) ?? 0
    if (startable && n < pool.maxConcurrentPerNode && scheduleStart(pass, pool, d, guests)) busy.set(node, n + 1)
    // Left there, the VM would stay on for as long as the pool is held.
    else if (shownOn(d)) await advance(d, { hostKeyStep: "read", hostKeyStepAt: pass.deps.now() })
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
        if (started) await advance(d, { hostKeyStep: "read", hostKeyStepAt: pass.deps.now() })
        return
      }
      if (r.reason instanceof LeaseLost) return
      console.error(`[vdi-reconciler] start of desktop ${d.id} (VMID ${d.vmid}) for its host key failed:`, message(r.reason))
      if (r.reason instanceof NotAsked) return
      if (await advance(d, { attempts: d.attempts + 1 }) && d.attempts >= MAX_STARTS) fail(pass, pool, d, guests, "host_key_boot_failed")
    },
  })
}

function scheduleShutdown(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests) {
  let asked = false
  schedule(pass, {
    pool,
    node: nodeOf(d, guests),
    run: async () => {
      const vm = await locatedForWrite(pass, pool, d, guests)
      if (!vm) return
      await pass.deps.shutdownDesktop(pool, vm)
      asked = true
    },
    done: async r => {
      if (r.status === "fulfilled") {
        if (asked) await advance(d, { hostKeyStep: "stop", hostKeyStepAt: pass.deps.now() })
        return
      }
      if (r.reason instanceof LeaseLost) return
      console.error(`[vdi-reconciler] shutdown of desktop ${d.id} (VMID ${d.vmid}) failed:`, message(r.reason))
      // A VM that is not there is an answer; a refusal or an error of Proxmox is not.
      if (overdue(pass, d, r.reason instanceof NoSuchVm)) fail(pass, pool, d, guests, "host_key_stop_timeout")
    },
  })
}
