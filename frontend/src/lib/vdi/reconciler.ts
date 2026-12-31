/**
 * VDI reconciler (roadmap#285): one periodic pass keeps every pool at its
 * size, destroys the desktops being deleted and closes the sessions their portal
 * stopped reporting.
 *
 * Load on Proxmox, measured on the lab before this was written:
 * - state is read from the inventory cache (one /cluster/resources per
 *   connection, shared with the UI), never a status call per VM;
 * - every write (clone, destroy) goes through runCapped, at most
 *   `maxConcurrentPerNode` (default 2) per node, retried on a storage lock
 *   timeout or a dropped connection, and at most MAX_JOBS_PER_NODE per pass so
 *   a large pool fills over several passes instead of one long burst;
 * - a refusal (quota, VMID range) is recorded on the pool and the pool is left
 *   alone for REFUSAL_BACKOFF_MS, unless its settings change.
 *
 * A pool made before RDP, which offers nothing, gets no new desktop: those it has
 * are watched, given back and destroyed like any other.
 *
 * A desktop is not ready once cloned: it is booted and configured for RDP first,
 * one step per pass (rdpSteps.ts). In a pool with a domain it joins it then, and
 * its computer leaves the directory after its VM, beside the queue of the writes
 * to Proxmox (domainJoin.ts).
 * In a pool of applications it is a server that people share: it gets a role instead of
 * being shut down, and stays on. It is then looked at every minute, and started when it
 * is found off (appsServers.ts). Nobody is ever assigned to it, and nothing destroys it
 * but a deletion or an update: a pool made smaller keeps those it has.
 * The templates being built from a VM advance the same way (templateBuild.ts), and so do
 * the updates of a pool to another version of its template, which destroy the desktops
 * nobody has and, one after the other, the servers of applications (poolUpdate.ts).
 * What a pool decides for the desktops their users have left, or for those to keep on,
 * is applied here too (sessionRules.ts).
 *
 * Safety against the inventory cache: a failed /cluster/resources reads as a
 * cluster without guests, so nothing is judged on a map that lacks the pool's
 * template, and a missing VM must be missing on two passes. A VMID given to
 * another VM keeps its old name in the cache for minutes, so the cache only
 * schedules: right before anything is done to a VM, Proxmox itself must say that
 * it still carries the desktop's name. Without its answer nothing is done.
 *
 * One process runs it, the holder of the `vdi-reconciler` lease (HA replicas,
 * several dev servers), renewed before every PVE write. Timer discipline as in
 * lib/gpu/billing/sampler.ts.
 */
import type { VdiDesktop, VdiPool } from "@prisma/client"

import type { AuditLogEntry } from "@/lib/audit"
import { prisma } from "@/lib/db/prisma"

import { withPlaces } from "./appPlaces"
import { lookAtServers, scheduleServerStarts, type ServerMemory } from "./appsServers"
import { ofServer } from "./appsPool"
import { missingDesktops, runPoolUpdates, waitsForDestroys, type UpdateDeps, type UpdateMemory } from "./poolUpdate"
import type { AddressResult } from "./desktopAddress"
import { inDirectory, leaveDomain, startLeaving, type DomainMemory, type GoneVm, type Leaving } from "./domainJoin"
import type { DesktopSession } from "./guestSession"
import type { LinuxState } from "./linuxGuest"
import { isRetryablePveError, runCapped } from "./pveQueue"
import { bootStep, freeOrBoot, isPrepError, offersRdp, prepBlock, readPrepSteps, schedulePrepSteps, WINDOWS_NAME, type KnownSystem, type PrepMemory } from "./rdpSteps"
import { cachedNode, holdLease, isOurs, LeaseLost, message, safeAudit, schedule, takePlace, turnOf, type Guests, type Job, type Pass, type PoolRow } from "./reconcilerPass"
import { scheduleSources, sweepSources, wantedSources, type SourcesAnswer } from "./rdpSources"
import { scheduleSessionRules, sweepRules, type RuleMemory, type SignOutAnswer } from "./sessionRules"
import { endSessionRow } from "./sessionState"
import { WAITS_FOR_DIRECTORY } from "./stuck"
import { loadBuilds, runBuildSteps, type BuildMemory, type TemplateBuildDeps, type VmOwner } from "./templateBuild"
import type { changeServerMembers, configureRdp, joinDomain, prepareAppsServer, PublishedApp, publishApps, readServer, renewMachinePassword, signOutCutSessions, WindowsDomain, WindowsIdentity, WindowsState } from "./windowsGuest"

export const VDI_RECONCILER_LEASE = "vdi-reconciler"
export const VDI_RECONCILER_TICK_MS = 30_000
export const VDI_RECONCILER_INITIAL_DELAY_MS = 20_000
export const VDI_RECONCILER_LEASE_TTL_MS = 3 * 60_000
/** The portal that relays a session keeps it alive with a heartbeat every 30 s: without one for this long it is closed as lost. */
export const VDI_SESSION_LOST_AFTER_MS = 90_000
/** A refused pool is not tried again before this, unless its settings change. */
export const REFUSAL_BACKOFF_MS = 5 * 60_000
/** A desktop younger than this may not be in the inventory cache yet. */
const VANISHED_GRACE_MS = 5 * 60_000
/** A desktop still provisioning after this was left by a dead pass. */
const PROVISION_STALE_MS = 15 * 60_000
/** The cap per node of the jobs that no pool sets one for. */
const DEFAULT_PER_NODE = 2
/** Passes in a row a VM must be missing before its desktop is marked. */
const MISSING_PASSES = 2

export type ReconcilerGuest = {
  node: string; status: string; template: boolean; type?: string; pool?: string | null; name?: string
  /** Figures of the "My desktops" card, from the same inventory read. */
  cpu?: number; maxcpu?: number; mem?: number; maxmem?: number; uptime?: number
}

/** A clone PVE was never asked to run (quota, scope, range): no VM exists. */
export class VdiRefusal extends Error {}

/** What the reconciler remembers between passes (lost on restart: only delays). */
export interface ReconcilerMemory {
  missing: Map<string, number>
  backoff: Map<string, { until: number; settings: string }>
  prep: Map<string, PrepMemory>
  /** The servers of applications that are ready. */
  servers: Map<string, ServerMemory>
  builds: Map<string, BuildMemory>
  /** The servers that an update of their pool is to replace. */
  updates: Map<string, UpdateMemory>
  domains: Map<string, DomainMemory>
  /** When each desktop was last asked to let in the portals only, and which (rdpSources.ts). */
  sources: Map<string, { asked: string; at: number }>
  /** The desktops the rules of their pool were applied to (sessionRules.ts). */
  rules: Map<string, RuleMemory>
  /** The desktops being deleted whose VM is gone, and whose computer is still to remove. */
  gone: Map<string, GoneVm>
  /** When a job of a pool on a node, and about a desktop, a build or the clones of a pool, was last started. */
  served: Map<string, number>
}

export function newReconcilerMemory(): ReconcilerMemory {
  return { missing: new Map(), backoff: new Map(), prep: new Map(), servers: new Map(), builds: new Map(), updates: new Map(), domains: new Map(), rules: new Map(), sources: new Map(), gone: new Map(), served: new Map() }
}

const sharedMemory = newReconcilerMemory()

export type DesktopVm = Pick<VdiDesktop, "vmid" | "node" | "name">

export interface VdiReconcilerDeps {
  /** The licence carries `vdi`: without it nothing is read, no PVE call is spent. */
  licensed: () => Promise<boolean>
  /** Takes or renews the lease; called before the pass and before every PVE write. */
  acquireLease: () => Promise<boolean>
  /** Guests of a connection from the inventory cache, null when it cannot be read. */
  readGuests: (connectionId: string) => Promise<Map<number, ReconcilerGuest> | null>
  /** A free VMID for a desktop of `pool`, none of `taken`; null when the range is full. */
  nextVmid: (pool: VdiPool, taken: Set<number>) => Promise<number | null>
  /** Linked clone of the template, resolved once the PVE task ended. */
  cloneDesktop: (pool: VdiPool, vmid: number, name: string) => Promise<void>
  /** Stop then destroy the desktop VM on `node`, resolved once gone (a VM already gone is fine). */
  destroyDesktop: (owner: VmOwner, desktop: DesktopVm) => Promise<void>
  /** The VM under a VMID, asked to Proxmox itself, first on `node` when given: null only when no such VM, throws on any other error. */
  guestOnPve: (pool: VdiPool, vmid: number, node?: string) => Promise<{ node: string; name: string } | null>
  /** Power the VM on, resolved once the PVE task ended (one already running is fine); never waits for the guest. */
  startDesktop: (owner: VmOwner, desktop: DesktopVm) => Promise<void>
  /** Ask for a clean shutdown, forced after 120 s, without waiting for it. */
  shutdownDesktop: (pool: VdiPool, desktop: DesktopVm) => Promise<void>
  /** Of a desktop that has a user: never cut, whatever time its system takes. */
  askShutdown: (pool: VdiPool, desktop: DesktopVm) => Promise<void>
  /** Force the VM off (one already off is fine). */
  stopDesktop: (owner: VmOwner, desktop: DesktopVm) => Promise<void>
  /** Is the VM off, asked to Proxmox itself; throws when it does not say. */
  desktopStopped: (pool: VdiPool, desktop: DesktopVm) => Promise<boolean>
  /** Sign out of a prepared desktop those who left their session cut, and wait until nobody is any more. Nothing is done while somebody has it on screen. */
  signOutDesktop: (pool: VdiPool, desktop: DesktopVm & Pick<VdiDesktop, "machineSid">) => Promise<SignOutAnswer>
  /** Who is on a prepared desktop, as it says itself. Null when it does not answer. */
  lookAtDesktop: (pool: VdiPool, desktop: DesktopVm & Pick<VdiDesktop, "machineSid">) => Promise<DesktopSession | null>
  /** The memory of each node of the connection, in bytes. */
  nodeMemory: (pool: VdiPool) => Promise<Map<string, number>>
  /**
   * The eleven below ask the guest through its agent; they throw when Proxmox did not
   * answer. These three ask which system it runs first, unless `known` says it, and
   * write it there: then Windows (windowsGuest.ts) or Linux (linuxGuest.ts). While it
   * is not known they answer as for a silent agent, and run nothing in the guest.
   */
  guestState: (pool: VdiPool, desktop: DesktopVm, known: KnownSystem) => Promise<WindowsState | LinuxState>
  /** Names the computer as the desktop. */
  configureGuest: (pool: VdiPool, desktop: DesktopVm, known: KnownSystem) => ReturnType<typeof configureRdp>
  guestIdentity: (pool: VdiPool, desktop: DesktopVm, known: KnownSystem) => Promise<WindowsIdentity>
  /** For the copy a Windows template is built from: another system is refused. */
  windowsState: (owner: VmOwner, desktop: DesktopVm) => Promise<WindowsState>
  /** The domain it is a member of, and its secure channel with `controller`, or with the one Windows has. */
  readDomain: (pool: VdiPool, desktop: DesktopVm, controller: string | null) => Promise<WindowsDomain>
  /** With the one-time password of its computer, at the controller that has it; Windows restarts. */
  joinDomain: (pool: VdiPool, desktop: DesktopVm, input: { domain: string; controller: string; password: string }) => ReturnType<typeof joinDomain>
  /** Ends that one-time password, at `controller` or at the one Windows picks. */
  renewMachinePassword: (pool: VdiPool, desktop: DesktopVm, input: { domain: string; controller: string | null }) => ReturnType<typeof renewMachinePassword>
  /** One step further with the role of an applications server, with the licence server and the delay of its pool. Not on one in use without that role: Windows would restart. */
  prepareAppsServer: (pool: VdiPool, desktop: DesktopVm) => ReturnType<typeof prepareAppsServer>
  /** Who is on an applications server, and how it stands. Beside the settings it was last given. */
  readServer: (pool: VdiPool, desktop: DesktopVm & Pick<VdiDesktop, "licenseServer" | "sessionRules">) => ReturnType<typeof readServer>
  /** Signs out of an applications server the people who left their session for that long. */
  signOutCutSessions: (pool: VdiPool, desktop: DesktopVm, input: Parameters<typeof signOutCutSessions>[1]) => ReturnType<typeof signOutCutSessions>
  /** Makes `apps` the applications of ours that an applications server allows. Not on one without the role. */
  publishApps: (pool: VdiPool, desktop: DesktopVm, apps: PublishedApp[], revision: number) => ReturnType<typeof publishApps>
  /** Lets domain accounts into an applications server, and puts out some that ProxCenter had let in. */
  changeServerMembers: (pool: VdiPool, desktop: DesktopVm, change: Parameters<typeof changeServerMembers>[1]) => ReturnType<typeof changeServerMembers>
  /** Has a prepared desktop let in to Remote Desktop these networks only, or anybody when there is none. `sessions`: how many are open there. */
  limitRdp: (pool: VdiPool, desktop: DesktopVm & Pick<VdiDesktop, "machineSid">, sources: string[], sessions: number) => Promise<SourcesAnswer>
  /** One look at the address of the desktop, inside the networks of the pool. */
  desktopAddress: (pool: VdiPool, desktop: DesktopVm) => Promise<AddressResult>
  /** What only the update of a pool to another version of its template asks for. */
  updates: UpdateDeps
  /** What only a template build asks for, but for `provisioning`. */
  builds: TemplateBuildDeps
  audit: (entry: AuditLogEntry) => Promise<unknown>
  now: () => Date
  /** `leavingMs`: until when a pass waits for the directories, from its start. */
  queue?: { retries: number; backoffMs: number[]; leavingMs?: number }
  memory?: ReconcilerMemory
}

export type VdiPassReport = { leader: boolean; licensed: boolean; cloned: number; failed: number; destroyed: number; closedLost: number }

/** For how long after its first job a pass starts others. */
const START_BUDGET_MS = 60_000
/** From the start of a pass, half of VDI_RECONCILER_TICK_MS: waiting for a directory never puts off the next one. */
const LEAVING_WAIT_MS = 15_000
/** Older than this, a turn is as good as none. */
const SERVED_KEPT_MS = 60 * 60_000
const HELD_STATES = new Set(["assigned", "in_use"])
/** Refusal texts shown as they are: the tenant's own quota figures, or our codes. */
const SHOWN_REFUSAL = /^(Quota exceeded|vmid_range_full|vmid_scan_failed)/

/** What a refusal depends on: a change to any of these ends the back-off. */
const settingsOf = (p: VdiPool) => JSON.stringify([p.enabled, p.templateVmid, p.templateNode, p.minSize, p.maxSize, p.spareCount, p.namePattern, p.maxConcurrentPerNode])

async function closeLostSessions(pass: Pass): Promise<number> {
  const { now } = pass
  const lost = await prisma.vdiSession.findMany({
    where: { endedAt: null, lastSeenAt: { lt: new Date(now.getTime() - VDI_SESSION_LOST_AFTER_MS) } },
    include: { desktop: { include: { pool: { select: { tenantId: true } } } } },
  })
  let closed = 0
  for (const s of lost) {
    // The portal may report the end at the same moment: keep its reason.
    if (!(await endSessionRow(s.id, "lost", now))) continue
    closed++
    await safeAudit(pass, {
      action: "vdi.session.end", category: "vdi", resourceType: "vdi_desktop", resourceId: s.desktopId, resourceName: s.desktop.name,
      tenantId: s.desktop.pool.tenantId, status: "warning", details: { sessionId: s.id, vdiUserId: s.vdiUserId, portalId: s.portalId, protocol: s.protocol, reason: "lost" },
    })
  }
  return closed
}

/**
 * A pool being deleted keeps no desktop: the deletion marked those it saw, a
 * clone recorded right after it is marked here, and its VM destroyed.
 */
async function markDeleted(pools: PoolRow[]) {
  for (const pool of pools) {
    const left = pool.deletingAt ? pool.desktops.filter(d => d.state !== "deleting") : []
    if (left.length === 0) continue
    await prisma.vdiDesktop.updateMany({ where: { poolId: pool.id, state: { not: "deleting" } }, data: { state: "deleting" } })
    for (const d of left) d.state = "deleting"
  }
}

/** Mark the desktops whose VM is gone, bring back the ones whose VM returned, settle stale provisioning rows. */
async function judgeDesktops(pass: Pass, pool: PoolRow, guests: Guests) {
  for (const d of pool.desktops) {
    const age = pass.now.getTime() - d.updatedAt.getTime()
    if ((d.state === "ready" || HELD_STATES.has(d.state)) && age > VANISHED_GRACE_MS) {
      await judgeLive(pass, d, guests)
    } else if (d.state === "error" && d.error === "vm_missing" && isOurs(d, guests)) {
      const data = d.assignedVdiUserId ? { state: "assigned", error: null } : await freeOrBoot(pass, pool, d)
      await prisma.vdiDesktop.updateMany({ where: { id: d.id, state: "error" }, data })
      Object.assign(d, data)
    } else if (d.state === "provisioning" && !d.prepStep && age > PROVISION_STALE_MS) {
      // A desktop being prepared is not stale: it may wait for its boot as long as it takes, and its other steps have limits of their own.
      const data = isOurs(d, guests) ? await freeOrBoot(pass, pool, d) : { state: "error", error: "provision_interrupted" }
      await prisma.vdiDesktop.updateMany({ where: { id: d.id, state: "provisioning", prepStep: null }, data })
      Object.assign(d, data)
    }
  }
}

async function judgeLive(pass: Pass, d: VdiDesktop, guests: Guests) {
  if (isOurs(d, guests)) {
    pass.memory.missing.delete(d.id)
    return
  }
  const seen = (pass.memory.missing.get(d.id) ?? 0) + 1
  pass.memory.missing.set(d.id, seen)
  if (seen < MISSING_PASSES) return
  pass.memory.missing.delete(d.id)
  // The user stays assigned: the desktop comes back if its VM does.
  await prisma.vdiDesktop.updateMany({ where: { id: d.id, state: d.state }, data: { state: "error", error: "vm_missing" } })
  d.state = "error"
}

/** The last thing done for a desktop: its VM is gone, and its computer. Once: a removal that outlived its pass may have done it. */
async function forget(pass: Pass, pool: VdiPool, d: VdiDesktop, { node, vmGone }: Omit<GoneVm, "triedAt">) {
  // Its accounts go with a server of applications (appPlaces.ts).
  const { count } = await withPlaces(pool.id, tx => tx.vdiDesktop.deleteMany({ where: { id: d.id } }))
  pass.memory.gone.delete(d.id)
  if (count === 0) return
  pass.report.destroyed++
  await safeAudit(pass, {
    action: "vdi.desktop.delete", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name,
    tenantId: pool.tenantId, details: { poolId: pool.id, vmid: d.vmid, node, vmGone },
  })
}

/**
 * Schedules the VMs to destroy, and returns the desktops that only wait for their
 * directory: they take no place in the queue of the VMs. Their row says it, also to
 * a ProxCenter that has just started. One whose VM is seen again is destroyed again.
 * `leaving` gets those whose VM is found to be gone by these jobs.
 */
function scheduleDestroys(pass: Pass, pool: PoolRow, guests: Guests, leaving: Leaving[]): Leaving[] {
  const deleting = pool.desktops.filter(d => d.state === "deleting")
  const waits = (d: VdiDesktop) => !isOurs(d, guests) && (pass.memory.gone.has(d.id) || WAITS_FOR_DIRECTORY.includes(d.error ?? ""))
  // Those that have a VM first: the others may only need a look.
  const left = deleting.filter(d => !waits(d)).sort((a, b) => Number(isOurs(b, guests)) - Number(isOurs(a, guests)))
  for (const d of left) {
    let guest: { node: string } | null = null
    schedule(pass, {
      pool,
      about: d.id,
      node: cachedNode(d, guests) ?? d.node,
      run: async () => {
        // Never by VMID alone, nor on the word of the cache: the number may belong to another VM by now.
        const live = await pass.deps.guestOnPve(pool, d.vmid, cachedNode(d, guests))
        guest = live?.name === d.name ? live : null
        await holdLease(pass)
        if (guest) await pass.deps.destroyDesktop(pool, { vmid: d.vmid, node: guest.node, name: d.name })
      },
      done: async r => {
        if (r.status === "fulfilled") {
          const gone = { node: guest?.node ?? d.node, vmGone: !guest }
          if (!inDirectory(pool, d) && (await leaveDomain(pass, pool, d))) return forget(pass, pool, d, gone)
          pass.memory.gone.set(d.id, { ...gone, triedAt: 0 })
          leaving.push({ pool, d })
        } else if (!(r.reason instanceof LeaseLost)) {
          pass.report.failed++
          console.error(`[vdi-reconciler] destroy of desktop ${d.id} failed:`, message(r.reason))
          await prisma.vdiDesktop.updateMany({ where: { id: d.id }, data: { error: "destroy_failed" } })
        }
      },
    })
  }
  return deleting.filter(waits).map(d => ({ pool, d }))
}

/** May the pass provision `pool`? Records why not. */
function provisionable(pass: Pass, pool: PoolRow, guests: Guests | null): guests is Guests {
  if (pool.deletingAt || !pool.enabled || !guests) return false
  const backoff = pass.memory.backoff.get(pool.id)
  if (backoff && backoff.settings === settingsOf(pool) && pass.now.getTime() < backoff.until) return false
  pass.memory.backoff.delete(pool.id)
  const template = guests.get(pool.templateVmid)
  if (!template || !template.template) {
    pass.poolError.set(pool.id, "template_missing")
    return false
  }
  pass.poolError.set(pool.id, null)
  return true
}

function refuse(pass: Pass, pool: VdiPool, code: string) {
  pass.refused.add(pool.id)
  pass.poolError.set(pool.id, code)
  pass.memory.backoff.set(pool.id, { until: pass.now.getTime() + REFUSAL_BACKOFF_MS, settings: settingsOf(pool) })
}

/**
 * Names for the next desktops of the pool, one per call. A Windows name holds 15
 * characters, so the lowest free number is taken, one no VM of the cluster has,
 * nor any desktop of the domain. Null when none fits.
 */
function desktopNames(pass: Pass, pool: PoolRow): () => string | null {
  const used = [pass.names.get(pool.connectionId), pool.domainId ? pass.domainNames.get(pool.domainId) : undefined].filter(names => names !== undefined)
  let n = 0
  return () => {
    let name: string
    do {
      name = pool.namePattern.replace("{n}", String(++n))
      if (!WINDOWS_NAME.test(name)) return null
    } while (used.some(names => names.has(name.toLowerCase())))
    for (const names of used) names.add(name.toLowerCase())
    return name
  }
}

function scheduleClones(pass: Pass, pool: PoolRow) {
  const toCreate = missingDesktops(pool)
  const nextName = desktopNames(pass, pool)

  for (let k = 0; k < toCreate; k++) {
    const name = nextName()
    if (name === null) {
      // Desktops being deleted give their numbers back at a later pass.
      if (!pool.desktops.some(d => d.state === "deleting")) pass.poolError.set(pool.id, "rdp_name_pattern")
      break
    }
    let rowId: string | null = null
    let vmid = 0
    const scheduled = schedule(pass, {
      pool,
      about: `${pool.id}:clones`,
      node: pool.templateNode,
      run: async () => {
        if (pass.refused.has(pool.id)) throw new VdiRefusal("skipped")
        await holdLease(pass)
        // The VMID is picked right before the clone, so nothing else takes it meanwhile.
        const picked = await pass.deps.nextVmid(pool, pass.taken).catch(e => { throw new VdiRefusal(message(e)) })
        if (picked === null) throw new VdiRefusal("vmid_range_full")
        vmid = picked
        pass.taken.add(vmid)
        // Deleted since the pass read it, while this clone was queued: nothing would ever destroy the new VM.
        const current = await prisma.vdiPool.findUnique({ where: { id: pool.id }, select: { deletingAt: true } })
        if (!current || current.deletingAt) throw new VdiRefusal("skipped")
        rowId = crypto.randomUUID()
        await prisma.vdiDesktop.create({ data: { id: rowId, poolId: pool.id, vmid, node: pool.targetNode || pool.templateNode, name, state: "provisioning", templateVmid: pool.templateVmid, createdAt: pass.deps.now() } })
        try {
          await pass.deps.cloneDesktop(pool, vmid, name)
        } catch (e) {
          if (e instanceof VdiRefusal) refuse(pass, pool, SHOWN_REFUSAL.test(e.message) ? e.message : "clone_refused")
          throw e
        }
      },
      done: r => cloneDone(pass, pool, r, rowId, vmid, name),
    })
    if (!scheduled) break
  }
}

async function cloneDone(pass: Pass, pool: VdiPool, r: PromiseSettledResult<void>, rowId: string | null, vmid: number, name: string) {
  if (r.status === "fulfilled" && rowId) {
    // A deletion during the clone wins: the row stays `deleting`.
    const { count } = await prisma.vdiDesktop.updateMany({ where: { id: rowId, state: "provisioning" }, data: bootStep(pass.deps.now()) })
    if (count === 1) pass.report.cloned++
    await safeAudit(pass, { action: "vdi.desktop.provision", category: "vdi", resourceType: "vdi_desktop", resourceId: rowId, resourceName: name, tenantId: pool.tenantId, details: { poolId: pool.id, vmid } })
    return
  }
  if (r.status === "fulfilled" || r.reason instanceof LeaseLost) return
  if (r.reason instanceof VdiRefusal) {
    if (r.reason.message === "skipped") return
    pass.report.failed++
    if (!pass.refused.has(pool.id)) refuse(pass, pool, SHOWN_REFUSAL.test(r.reason.message) ? r.reason.message : "clone_refused")
    // Nothing was created: free the VMID and the row.
    if (rowId) await prisma.vdiDesktop.deleteMany({ where: { id: rowId, state: "provisioning" } })
    return
  }
  pass.report.failed++
  // The PVE text can name nodes or guests outside a tenant's vDC: a code is kept, the text goes to the log.
  console.error(`[vdi-reconciler] clone of ${name} (VMID ${vmid}) failed:`, message(r.reason))
  if (rowId) await prisma.vdiDesktop.updateMany({ where: { id: rowId, state: "provisioning" }, data: { state: "error", error: "clone_failed", attempts: { increment: 1 } } })
  await safeAudit(pass, { action: "vdi.desktop.provision", category: "vdi", resourceType: "vdi_desktop", resourceId: rowId ?? undefined, resourceName: name, tenantId: pool.tenantId, status: "failure", errorMessage: "clone_failed", details: { poolId: pool.id, vmid, ...ofServer(pool) } })
}

/** By the time of the last job, the oldest or none first: those a pass had no time for come before those it served. */
const byTurn = (pass: Pass, ...ids: Array<(j: Job) => string>) => (a: Job, b: Job) =>
  ids.reduce((order, id) => order || (pass.memory.served.get(id(a)) ?? 0) - (pass.memory.served.get(id(b)) ?? 0), 0)

/**
 * Runs what is scheduled. Every pool waits for the end of a pass: once it has
 * started jobs for START_BUDGET_MS, a slow node gets no more of them. A job that
 * was not started leaves no trace, and the next pass finds the same thing to do.
 */
async function runJobs(pass: Pass) {
  const jobs = pass.jobs.splice(0).sort(byTurn(pass, turnOf, j => j.about)).filter(j => takePlace(pass.perNode, j.node))
  if (jobs.length === 0) return
  const clock = () => pass.deps.now().getTime()
  const startedAt = (pass.startedAt ??= clock())
  const caps = jobs.flatMap(j => j.pool?.maxConcurrentPerNode ?? [])
  const results = await runCapped(jobs.map(j => ({
    node: j.node,
    run: () => {
      for (const id of [turnOf(j), j.about]) pass.memory.served.set(id, clock())
      return j.run()
    },
  })), {
    mayStart: () => clock() - startedAt < START_BUDGET_MS,
    perNode: caps.length > 0 ? Math.min(...caps) : DEFAULT_PER_NODE,
    retries: pass.deps.queue?.retries ?? 3,
    backoffMs: pass.deps.queue?.backoffMs ?? [2_000, 5_000, 10_000],
    isRetryable: isRetryablePveError,
  })
  for (let i = 0; i < jobs.length; i++) {
    const result = results[i]
    if (!result) continue
    try {
      await jobs[i].done(result)
    } catch (e) {
      console.error("[vdi-reconciler] could not record a result:", message(e))
    }
  }
}

async function settlePools(pass: Pass, pools: PoolRow[]) {
  for (const pool of pools) {
    if (pool.deletingAt && (await prisma.vdiDesktop.count({ where: { poolId: pool.id } })) === 0) {
      await prisma.vdiPool.deleteMany({ where: { id: pool.id } })
      continue
    }
    if (!pass.poolError.has(pool.id)) continue
    // What keeps it from growing comes first.
    const lastError = pass.poolError.get(pool.id) ?? (pass.memoryShort.has(pool.id) ? "node_memory_full" : null)
    if (lastError !== pool.lastError) await prisma.vdiPool.updateMany({ where: { id: pool.id }, data: { lastError } })
  }
}

/** The template builds that hold a VMID. None when they cannot be read: the pools do not depend on them. */
async function buildsOfPass(): Promise<Awaited<ReturnType<typeof loadBuilds>>> {
  try {
    return await loadBuilds()
  } catch (e) {
    console.error("[vdi-reconciler] the template builds cannot be read:", message(e))
    return []
  }
}

export async function runVdiPass(deps: VdiReconcilerDeps): Promise<VdiPassReport> {
  const report: VdiPassReport = { leader: false, licensed: false, cloned: 0, failed: 0, destroyed: 0, closedLost: 0 }
  if (!(await deps.licensed())) return report
  report.licensed = true
  if (!(await deps.acquireLease())) return report
  report.leader = true

  const pass: Pass = {
    deps, memory: deps.memory ?? sharedMemory, now: deps.now(), report,
    taken: new Set((await prisma.vdiDesktop.findMany({ select: { vmid: true } })).map(d => d.vmid)),
    names: new Map(), domainNames: new Map(), queued: new Map(), perNode: new Map(), poolError: new Map(), refused: new Set(), prepFailed: new Map(), updating: new Set(), silent: new Set(), nodeMemory: new Map(), startedMemory: new Map(), memoryShort: new Set(), jobs: [], leaseLost: false,
  }
  report.closedLost = await closeLostSessions(pass)

  const builds = await buildsOfPass()
  for (const b of builds) if (b.vmid !== null) pass.taken.add(b.vmid)
  const pools = await prisma.vdiPool.findMany({ include: { desktops: true }, orderBy: { createdAt: "asc" } })
  await markDeleted(pools)
  const guestsByConnection = new Map<string, Guests | null>()
  for (const pool of pools) {
    if (!guestsByConnection.has(pool.connectionId)) guestsByConnection.set(pool.connectionId, await deps.readGuests(pool.connectionId).catch(() => null))
    const guests = guestsByConnection.get(pool.connectionId) ?? null
    for (const g of guests?.keys() ?? []) pass.taken.add(g)
    const names = pass.names.get(pool.connectionId) ?? new Set([...(guests?.values() ?? [])].map(g => (g.name ?? "").toLowerCase()))
    const inDomain = pool.domainId ? pass.domainNames.get(pool.domainId) ?? new Set<string>() : null
    for (const d of pool.desktops) {
      names.add(d.name.toLowerCase())
      inDomain?.add(d.name.toLowerCase())
    }
    pass.names.set(pool.connectionId, names)
    if (pool.domainId && inDomain) pass.domainNames.set(pool.domainId, inDomain)
    // A failed /cluster/resources reads as no guest at all: the pool's own
    // template is the witness that the map is real.
    if (guests && guests.has(pool.templateVmid)) await judgeDesktops(pass, pool, guests)
  }
  const guestsOf = (pool: PoolRow) => guestsByConnection.get(pool.connectionId) ?? null
  const withGuests = pools.map(pool => ({ pool, guests: guestsOf(pool) }))
  // Side by side: a slow guest must not be waited for twice.
  await Promise.all([
    readPrepSteps(pass, withGuests),
    lookAtServers(pass, withGuests).catch(e => console.error("[vdi-reconciler] servers of applications not looked at:", message(e))),
    runBuildSteps(pass, builds).catch(e => console.error("[vdi-reconciler] template builds not looked at:", message(e))),
  ])

  // After the looks at the servers, which say who is on them, and before anything is scheduled.
  await runPoolUpdates(pass, withGuests).catch(e => console.error("[vdi-reconciler] updates of pools not looked at:", message(e)))

  for (const [id, at] of pass.memory.served) if (pass.now.getTime() - at > SERVED_KEPT_MS) pass.memory.served.delete(id)
  const deleting = new Set(pools.flatMap(p => p.desktops.filter(d => d.state === "deleting").map(d => d.id)))
  for (const id of pass.memory.gone.keys()) if (!deleting.has(id)) pass.memory.gone.delete(id)
  sweepRules(pass, pools)
  sweepSources(pass, pools)
  const sources = await wantedSources().catch(e => console.error("[vdi-reconciler] the addresses of the portals cannot be read:", message(e)))
  const waiting: Leaving[] = []
  const justGone: Leaving[] = []
  for (const pool of pools) {
    const guests = guestsOf(pool)
    // Destroying is safe on any real map: only a VM that Proxmox says still
    // carries the desktop's name is destroyed, anything else just loses its row.
    if (guests && guests.size > 0) waiting.push(...scheduleDestroys(pass, pool, guests, justGone))
    await schedulePrepSteps(pass, pool, guests)
    await scheduleServerStarts(pass, pool, guests)
    await scheduleSessionRules(pass, pool, guests).catch(e => console.error(`[vdi-reconciler] rules of pool ${pool.id} not applied: ${message(e)}`))
    if (sources) await scheduleSources(pass, pool, guests, sources).catch(e => console.error(`[vdi-reconciler] who may reach the desktops of pool ${pool.id} not written: ${message(e)}`))
    if (!offersRdp(pool)) {
      // Nothing more is made in it: whatever kept it from growing does not matter any more.
      pass.poolError.set(pool.id, null)
      continue
    }
    // A template or a network unfit for RDP would fill the pool with desktops in error.
    const blocked = prepBlock(pass, pool)
    if (blocked) {
      pass.poolError.set(pool.id, blocked)
      continue
    }
    if (isPrepError(pool.lastError)) pass.poolError.set(pool.id, null)
    if (provisionable(pass, pool, guests) && !waitsForDestroys(pass, pool)) scheduleClones(pass, pool)
  }

  // Beside the jobs, which never wait for a directory.
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<void>(resolve => { timer = setTimeout(resolve, pass.now.getTime() + (deps.queue?.leavingMs ?? LEAVING_WAIT_MS) - deps.now().getTime()) })
  const removals = startLeaving(pass, waiting, forget)
  try {
    await runJobs(pass)
    removals.push(...startLeaving(pass, justGone, forget))
    // The desktops whose last start just failed are stopped in the same pass.
    await runJobs(pass)
    await Promise.race([Promise.all(removals), waited])
  } finally {
    clearTimeout(timer)
  }
  await settlePools(pass, pools)
  return report
}
