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
 *   started;
 * - `read`: the key is asked for at every pass. Once stored, the VM is told to
 *   shut down; a stored key with this step is a shutdown still to be asked for;
 * - `stop`: waits for the VM to be stopped, then the desktop is `ready`.
 *
 * The step is in the database, so another process goes on from there. A
 * failure stops the VM first and marks the desktop in error after, so that a
 * process that dies in between finds the same failure again. Every change is
 * conditional on `provisioning` and on the step: a deletion wins.
 */
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import type { HostKeyRead } from "./hostKey"
import { holdLease, isOurs, LeaseLost, message, safeAudit, schedule, type Guests, type Pass, type PoolRow } from "./reconcilerPass"

/** A guest that has not answered a read by then is asked again at the next pass. */
export const HOST_KEY_READ_CUT_MS = 15_000
/** From the boot to the key, and from the shutdown to a stopped VM. */
const STEP_LIMIT_MS = 5 * 60_000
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

/** The reason the pool must not clone: its template gives desktops without a usable key. */
export function hostKeyBlock(pass: Pass, pool: PoolRow): string | null {
  const inError = pool.desktops.filter(d => d.state === "error" && isHostKeyError(d.error)).sort((a, b) => a.vmid - b.vmid)
  return inError[0]?.error ?? pass.hostKeyFailed.get(pool.id) ?? null
}

export const isHostKeyError = (code: string | null) => !!code?.startsWith("host_key_")

const steps = (pool: PoolRow) => pool.desktops.filter(d => d.state === "provisioning" && d.hostKeyStep).sort((a, b) => a.vmid - b.vmid)
const nodeOf = (d: VdiDesktop, guests: Guests) => (isOurs(d, guests) ? guests.get(d.vmid)!.node : d.node)
const overdue = (pass: Pass, d: VdiDesktop) => pass.deps.now().getTime() - (d.hostKeyStepAt ?? d.updatedAt).getTime() >= STEP_LIMIT_MS

/**
 * The desktop where its VM is now, or null when it has none: gone, or the
 * VMID belongs to another VM. The inventory cache may predate the clone:
 * what is not there is asked to Proxmox itself.
 */
async function located(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<VdiDesktop | null> {
  if (isOurs(d, guests)) return { ...d, node: guests.get(d.vmid)!.node }
  const live = await pass.deps.guestOnPve(pool, d.vmid)
  return live?.name === d.name ? { ...d, node: live.node } : null
}

/** Same, right before a PVE write: behind the lease. */
async function locatedForWrite(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): Promise<VdiDesktop | null> {
  await holdLease(pass)
  const vm = await located(pass, pool, d, guests)
  if (vm && !isOurs(d, guests)) await holdLease(pass)
  return vm
}

/** Write `data` if the desktop is still in the step this pass found it in. */
async function advance(d: VdiDesktop, data: Prisma.VdiDesktopUncheckedUpdateManyInput, extra: Prisma.VdiDesktopWhereInput = {}): Promise<boolean> {
  const { count } = await prisma.vdiDesktop.updateMany({ where: { id: d.id, state: "provisioning", hostKeyStep: d.hostKeyStep, ...extra }, data })
  if (count === 1) Object.assign(d, data)
  return count === 1
}

/** The answer of a read, or `otherwise` when it fails or takes too long, whatever the read does. */
function within<T>(read: () => Promise<T>, otherwise: T): Promise<T> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(otherwise), HOST_KEY_READ_CUT_MS)
    const end = (value: T) => { clearTimeout(timer); resolve(value) }
    read().then(end, e => {
      console.error("[vdi-reconciler] host key read failed:", message(e))
      end(otherwise)
    })
  })
}

/** The ready desktops nobody ever had, in a pool that gained SSH: their key is read first after all. */
async function sendBack(pass: Pass, pool: PoolRow, guests: Guests) {
  for (const d of pool.desktops) {
    if (d.state !== "ready" || !isOurs(d, guests) || !(await needsKeyRead(pool, d))) continue
    const data = bootStep(pass.now)
    // A user may be taking it at this very moment: the claim wins.
    const { count } = await prisma.vdiDesktop.updateMany({
      where: { id: d.id, state: "ready", assignedVdiUserId: null, sshHostKey: null, lastSessionEndAt: null }, data,
    })
    if (count === 1) Object.assign(d, data)
  }
}

/** The reads of every desktop in a step, all at once, and what they change. No PVE write is made here. */
export async function readHostKeySteps(pass: Pass, pools: { pool: PoolRow; guests: Guests }[]) {
  const reads: Promise<() => Promise<void>>[] = []
  for (const { pool, guests } of pools) {
    if (pool.deletingAt) continue
    await sendBack(pass, pool, guests)
    for (const d of steps(pool)) {
      if (d.hostKeyStep === "read" && !d.sshHostKey) {
        reads.push(within(async () => {
          const vm = await located(pass, pool, d, guests)
          return vm ? pass.deps.readHostKey(pool, vm) : PENDING
        }, PENDING).then(r => () => keyAnswered(pass, pool, d, guests, r)))
      } else if (d.hostKeyStep === "stop") {
        reads.push(within(async () => {
          const vm = await located(pass, pool, d, guests)
          return vm !== null && await pass.deps.desktopStopped(pool, vm)
        }, false).then(stopped => () => stopAnswered(pass, pool, d, guests, stopped)))
      }
    }
  }
  // One after the other: of two desktops with the same key, the second must see the first.
  for (const apply of await Promise.all(reads)) await apply()
}

async function keyAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, r: HostKeyRead) {
  if (r.status === "failed") return fail(pass, pool, d, guests, r.code)
  if (r.status === "pending") {
    if (overdue(pass, d)) fail(pass, pool, d, guests, "host_key_timeout")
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

async function stopAnswered(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, stopped: boolean) {
  if (stopped && d.sshHostKey) {
    await advance(d, { state: "ready", hostKeyStep: null, hostKeyStepAt: null, attempts: 0, error: null }, { sshHostKey: { not: null } })
  } else if (overdue(pass, d)) {
    fail(pass, pool, d, guests, "host_key_stop_timeout")
  }
}

/** Force the VM off, then mark the desktop. Not scheduled, or the lease lost: the next pass finds the same failure. */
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
        console.error(`[vdi-reconciler] stop of desktop ${d.id} after ${code} failed:`, message(r.reason))
      }
      if (!(await advance(d, { state: "error", error: code, hostKeyStep: null, hostKeyStepAt: null }))) return
      pass.report.failed++
      pass.poolError.set(pool.id, code)
      await safeAudit(pass, {
        action: "vdi.desktop.provision", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name,
        tenantId: pool.tenantId, status: "failure", errorMessage: code, details: { poolId: pool.id, vmid: d.vmid, ...details },
      })
    },
  })
}

/** The starts and shutdowns the steps of the pool call for, through the capped queue. */
export function scheduleHostKeySteps(pass: Pass, pool: PoolRow, guests: Guests) {
  if (pool.deletingAt) return
  const busy = new Map<string, number>()
  for (const d of steps(pool)) {
    if (d.hostKeyStep === "boot") continue
    busy.set(nodeOf(d, guests), (busy.get(nodeOf(d, guests)) ?? 0) + 1)
    if (d.hostKeyStep === "read" && d.sshHostKey) scheduleShutdown(pass, pool, d, guests)
  }
  for (const d of steps(pool)) {
    if (d.hostKeyStep !== "boot") continue
    if (d.attempts >= MAX_STARTS) {
      fail(pass, pool, d, guests, "host_key_boot_failed")
      continue
    }
    const node = nodeOf(d, guests)
    const n = busy.get(node) ?? 0
    if (n < pool.maxConcurrentPerNode && scheduleStart(pass, pool, d, guests)) busy.set(node, n + 1)
  }
}

function scheduleStart(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests): boolean {
  let startedAt: Date | null = null
  return schedule(pass, {
    pool,
    node: nodeOf(d, guests),
    run: async () => {
      const vm = await locatedForWrite(pass, pool, d, guests)
      if (!vm) throw new Error("no such VM")
      // Deleted since the pass began: nothing to start.
      if ((await prisma.vdiDesktop.count({ where: { id: d.id, state: "provisioning", hostKeyStep: "boot" } })) === 0) return
      await pass.deps.startDesktop(pool, vm)
      startedAt = pass.deps.now()
    },
    done: async r => {
      if (r.status === "fulfilled") {
        if (startedAt) await advance(d, { hostKeyStep: "read", hostKeyStepAt: startedAt })
        return
      }
      if (r.reason instanceof LeaseLost) return
      console.error(`[vdi-reconciler] start of desktop ${d.id} (VMID ${d.vmid}) for its host key failed:`, message(r.reason))
      if (await advance(d, { attempts: d.attempts + 1 }) && d.attempts >= MAX_STARTS) fail(pass, pool, d, guests, "host_key_boot_failed")
    },
  })
}

function scheduleShutdown(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests) {
  schedule(pass, {
    pool,
    node: nodeOf(d, guests),
    run: async () => {
      const vm = await locatedForWrite(pass, pool, d, guests)
      if (!vm) throw new Error("no such VM")
      await pass.deps.shutdownDesktop(pool, vm)
    },
    done: async r => {
      if (r.status === "fulfilled") {
        await advance(d, { hostKeyStep: "stop", hostKeyStepAt: pass.deps.now() })
        return
      }
      if (r.reason instanceof LeaseLost) return
      console.error(`[vdi-reconciler] shutdown of desktop ${d.id} (VMID ${d.vmid}) failed:`, message(r.reason))
      if (overdue(pass, d)) fail(pass, pool, d, guests, "host_key_stop_timeout")
    },
  })
}
