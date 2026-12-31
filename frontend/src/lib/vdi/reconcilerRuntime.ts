/**
 * Real dependencies of the VDI reconciler (roadmap#285) and its timer.
 *
 * Every PVE read goes through the inventory cache of the provider tenant (one
 * /cluster/resources per connection, shared with the UI). Writes reuse the
 * clone of the guest route (lib/guests/cloneCore: quota, vDC pool, VMID range,
 * network) and run under the pool's tenant, as if that tenant had asked.
 */
import { randomUUID } from "node:crypto"
import os from "node:os"

import type { VdiDesktop, VdiPool } from "@prisma/client"

import { forgetCachedGuest, setCachedGuestStatus } from "@/lib/cache/inventoryCache"
import { getConnectionById } from "@/lib/connections/getConnection"
import { sleep } from "@/lib/guestFileRestore/stream"
import { cloneGuestCore } from "@/lib/guests/cloneCore"
import { pveFetch } from "@/lib/proxmox/client"
import { isVmConfigNotFoundError } from "@/lib/proxmox/locateVm"
import { waitForTask, waitForTaskStopped } from "@/lib/proxmox/tasks"
import { releaseLease, tryAcquireLease } from "@/lib/scheduler/lease"
import { DEFAULT_TENANT_ID } from "@/lib/tenant"
import { runWithBackgroundTenant } from "@/lib/tenant/background"
import { findNextFreeVmid, getUsedVmidsForTenant, noteRecentVmidAllocation, resolveTenantVmidRange } from "@/lib/tenant/vmidRange"

import { desktopAddress } from "./desktopAddress"
import { codeOnly } from "./guestAgent"
import { type DesktopSession, limitRdp as limitRdpInGuest, lookAtSession, signOutCut } from "./guestSession"
import { configureLinux, desktopSystem, guestOs, linuxIdentity, linuxSealState, linuxSource, linuxState, startLinuxSeal, type GuestOs } from "./linuxGuest"
import { LogoffAgentUnavailable } from "./logoff"
import { readServerRules } from "./poolRules"
import type { KnownSystem } from "./rdpSteps"
import {
  runVdiPass, VdiRefusal,
  VDI_RECONCILER_INITIAL_DELAY_MS, VDI_RECONCILER_LEASE, VDI_RECONCILER_LEASE_TTL_MS, VDI_RECONCILER_TICK_MS,
  type DesktopVm, type ReconcilerGuest, type VdiReconcilerDeps,
} from "./reconciler"
import type { SignOutAnswer } from "./sessionRules"
import type { VmOwner } from "./templateBuild"
import { templateBuildPve } from "./templateBuildPve"
import { templateOs } from "./templateOs"
import { AGENT_SILENT, changeServerMembers, configureRdp, joinDomain, prepareAppsServer, publishApps, readDomain, readIdentity, readServer, renewMachinePassword, signOutCutSessions, startSysprep, sysprepState, windowsState } from "./windowsGuest"

/** What Proxmox says of a start, or a stop, that has nothing left to do. */
const ALREADY_RUNNING = /already running/i
const NOT_RUNNING = /not running/i
const GONE = /does not exist|no such VM|not found/i

export async function readGuests(connectionId: string): Promise<Map<number, ReconcilerGuest> | null> {
  return runWithBackgroundTenant(DEFAULT_TENANT_ID, async () => {
    const [{ getTenantInfrastructureScope }, { getInventorySWR }] = await Promise.all([
      import("@/lib/tenant/infraScope"),
      import("@/lib/inventory/fetchRawInventory"),
    ])
    const infra = await getTenantInfrastructureScope(DEFAULT_TENANT_ID)
    const { raw } = await getInventorySWR(DEFAULT_TENANT_ID, infra)
    const cluster = raw.clusters.find(c => c.id === connectionId)
    // An unreachable cluster says nothing about its guests: judge nothing.
    if (!cluster || cluster.status === "offline") return null
    const guests = new Map<number, ReconcilerGuest>()
    for (const node of cluster.nodes) {
      for (const g of node.guests) {
        guests.set(Number(g.vmid), { node: g.node || node.node, status: g.status, template: g.template === 1 || g.template === true, type: g.type, pool: g.pool ?? null, name: g.name, cpu: g.cpu, maxcpu: g.maxcpu, mem: g.mem, maxmem: g.maxmem, uptime: g.uptime })
      }
    }
    return guests
  })
}

/** Physical capacity (cores, bytes of memory) of each node of a connection, from the same inventory snapshot as readGuests; null when the cluster is unreachable. */
export async function readNodeCapacities(connectionId: string): Promise<Map<string, { cpu: number | null; mem: number | null }> | null> {
  return runWithBackgroundTenant(DEFAULT_TENANT_ID, async () => {
    const [{ getTenantInfrastructureScope }, { getInventorySWR }] = await Promise.all([
      import("@/lib/tenant/infraScope"),
      import("@/lib/inventory/fetchRawInventory"),
    ])
    const infra = await getTenantInfrastructureScope(DEFAULT_TENANT_ID)
    const { raw } = await getInventorySWR(DEFAULT_TENANT_ID, infra)
    const cluster = raw.clusters.find(c => c.id === connectionId)
    if (!cluster || cluster.status === "offline") return null

    return new Map(cluster.nodes.map(n => [n.node, { cpu: n.maxcpu ?? null, mem: n.maxmem ?? null }]))
  })
}

/** VMIDs the tenant range already holds, scanned once per tenant and pass. */
export function vmidAllocator() {
  const scanned = new Map<string, Promise<Set<number>>>()
  return async (pool: VmOwner, taken: Set<number>): Promise<number | null> => {
    const range = await resolveTenantVmidRange(pool.tenantId)
    if (range) {
      if (!scanned.has(pool.tenantId)) {
        scanned.set(pool.tenantId, runWithBackgroundTenant(pool.tenantId, async () => {
          const usage = await getUsedVmidsForTenant(pool.tenantId)
          // PVE only refuses duplicates inside one cluster: a cluster that
          // could not be scanned may hold the VMID we would pick.
          if (usage.unreachable.length > 0) throw new Error("vmid_scan_failed")
          return usage.used
        }))
      }
      const used = await scanned.get(pool.tenantId)!
      const vmid = findNextFreeVmid(range, new Set([...used, ...taken]))
      // The create dialogs of the tenant skip it from now on.
      if (vmid !== null) noteRecentVmidAllocation(pool.tenantId, vmid)
      return vmid
    }
    return runWithBackgroundTenant(pool.tenantId, async () => {
      const conn = await getConnectionById(pool.connectionId)
      let candidate = Number(await pveFetch<number | string>(conn, "/cluster/nextid"))
      while (taken.has(candidate)) candidate++
      return candidate
    })
  }
}

/** A clone task is a matter of seconds for a linked clone: wait longer, but not forever. */
const CLONE_WAIT_MS = 180_000
const DESTROY_WAIT_MS = 120_000

async function cloneDesktop(pool: VdiPool, vmid: number, name: string): Promise<void> {
  await runWithBackgroundTenant(pool.tenantId, async () => {
    const conn = await getConnectionById(pool.connectionId)
    let core
    try {
      core = await cloneGuestCore({
        conn,
        connectionId: pool.connectionId,
        type: "qemu",
        node: pool.templateNode,
        vmid: String(pool.templateVmid),
        // A linked clone stays on the template storage and node: PVE refuses `storage` for it.
        body: { newid: vmid, name, full: 0 },
        tenantId: pool.tenantId,
        defer: fn => { void fn().catch(e => console.error("[vdi-reconciler] post-clone work failed:", e)) },
      })
    } catch (e) {
      // A retry after an answer that never came back: the first clone made it.
      if (/already exists/i.test(e instanceof Error ? e.message : String(e)) && (await cloneIsOurs(conn, pool, vmid, name))) return
      throw e
    }
    if (core.ok === false) {
      const body = await core.response.json().catch(() => ({}))
      const detail = Array.isArray(body?.violations) && body.violations.length > 0 ? `: ${body.violations.join(", ")}` : ""
      throw new VdiRefusal(`${body?.error ?? `HTTP ${core.response.status}`}${detail}`)
    }
    // The clone task runs on the source node. waitForTaskStopped rides out a
    // poll that fails, so a dropped answer never re-runs a clone that worked.
    const end = await waitForTaskStopped(conn, pool.templateNode, core.upid, { timeoutMs: CLONE_WAIT_MS, intervalMs: 2_000 })
    if (!end.stopped) throw new Error("clone_timeout")
    if (end.exitstatus !== "OK") throw new Error(end.exitstatus)
  })
}

async function cloneIsOurs(conn: Parameters<typeof pveFetch>[0], pool: VdiPool, vmid: number, name: string): Promise<boolean> {
  const config = await pveFetch<{ name?: string }>(conn, `/nodes/${encodeURIComponent(pool.templateNode)}/qemu/${vmid}/config`).catch(() => null)
  return config?.name === name
}

/** The name of the VM under a VMID of a node, from its own config: the list of the cluster has the old one for some seconds. */
async function nameOnNode(conn: Parameters<typeof pveFetch>[0], node: string, vmid: number): Promise<string> {
  const current = await pveFetch<{ name?: string } | null>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/status/current`)
  if (typeof current?.name !== "string") throw new Error("vm_status_unreadable")
  return current.name
}

/** The caller has just made sure that the VM is the desktop's. */
async function destroyDesktop(pool: VmOwner, desktop: DesktopVm): Promise<void> {
  await runWithBackgroundTenant(pool.tenantId, async () => {
    const conn = await getConnectionById(pool.connectionId)
    const base = `/nodes/${encodeURIComponent(desktop.node)}/qemu/${desktop.vmid}`
    try {
      const stop = await pveFetch<string>(conn, `${base}/status/stop`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "" })
      if (stop) await waitForTask(conn, desktop.node, String(stop), { timeoutMs: DESTROY_WAIT_MS })
      // The stop may have been waited for: whose VM it is, asked again.
      if ((await nameOnNode(conn, desktop.node, desktop.vmid)) !== desktop.name) return
      // PVE reads the parameters of a DELETE from the URL only.
      const del = await pveFetch<string>(conn, `${base}?purge=1&destroy-unreferenced-disks=1`, { method: "DELETE" })
      if (del) await waitForTask(conn, desktop.node, String(del), { timeoutMs: DESTROY_WAIT_MS })
    } catch (e) {
      if (!GONE.test(e instanceof Error ? e.message : String(e))) throw e
    }
    forgetCachedGuest(pool.connectionId, "qemu", desktop.vmid)
  })
}

/** A start or stop task is PVE's own work, a few seconds: the guest is never waited for. */
const POWER_WAIT_MS = 30_000
const STATUS_LIMIT_MS = 15_000
/**
 * The end of a call to the guest agent, longer than those of windowsGuest.ts and
 * linuxGuest.ts give their scripts: one that is abandoned earlier still runs in the guest, and
 * the next one would run beside it.
 */
const AGENT_CALL_LIMIT_MS = 150_000

/** `fn` under the tenant of the pool (or the owner a template build names), with its connection and the API path of the VM. */
async function onDesktop<T>(pool: VmOwner, desktop: DesktopVm, fn: (conn: Awaited<ReturnType<typeof getConnectionById>>, base: string) => Promise<T>): Promise<T> {
  return runWithBackgroundTenant(pool.tenantId, async () =>
    fn(await getConnectionById(pool.connectionId), `/nodes/${encodeURIComponent(desktop.node)}/qemu/${desktop.vmid}`))
}

const post = (params: Record<string, string> = {}) =>
  ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() })

async function startDesktop(pool: VmOwner, desktop: DesktopVm): Promise<void> {
  await onDesktop(pool, desktop, async (conn, base) => {
    try {
      const upid = await pveFetch<string>(conn, `${base}/status/start`, post())
      if (upid) await waitForTask(conn, desktop.node, String(upid), { timeoutMs: POWER_WAIT_MS, intervalMs: 1_000, acceptWarnings: true })
    } catch (e) {
      if (!ALREADY_RUNNING.test(e instanceof Error ? e.message : String(e))) throw e
    }
    setCachedGuestStatus(pool.connectionId, "qemu", desktop.vmid, "running")
  })
}

const shutdownDesktop = (pool: VdiPool, desktop: DesktopVm) => shutdown(pool, desktop, { timeout: "120", forceStop: "1" })
/** Without `forceStop`: Windows may be installing its updates, and the files are those of a user. */
const askShutdown = (pool: VdiPool, desktop: DesktopVm) => shutdown(pool, desktop, { timeout: "300" })

async function shutdown(pool: VdiPool, desktop: DesktopVm, params: Record<string, string>): Promise<void> {
  await onDesktop(pool, desktop, async (conn, base) => {
    try {
      await pveFetch(conn, `${base}/status/shutdown`, post(params))
    } catch (e) {
      if (!NOT_RUNNING.test(e instanceof Error ? e.message : String(e))) throw e
    }
  })
}

async function stopDesktop(pool: VmOwner, desktop: DesktopVm): Promise<void> {
  await onDesktop(pool, desktop, async (conn, base) => {
    try {
      const upid = await pveFetch<string>(conn, `${base}/status/stop`, post())
      if (upid) await waitForTask(conn, desktop.node, String(upid), { timeoutMs: POWER_WAIT_MS, intervalMs: 1_000, acceptWarnings: true })
    } catch (e) {
      if (!NOT_RUNNING.test(e instanceof Error ? e.message : String(e))) throw e
    }
    setCachedGuestStatus(pool.connectionId, "qemu", desktop.vmid, "stopped")
  })
}

/** Of a prepared desktop: what it runs was seen then. */
type Prepared = DesktopVm & Pick<VdiDesktop, "machineSid">
/** Windows signs people out after it has answered: programs that are slow to close keep a session there. */
const SIGN_OUT_WAIT_MS = 25_000
const SIGN_OUT_POLL_MS = 2_000

async function lookAtDesktop(pool: VdiPool, desktop: Prepared): Promise<DesktopSession | null> {
  const linux = desktopSystem(desktop.machineSid) === "linux"
  const r = await askGuest(pool, desktop, (target, signal) => lookAtSession(target, linux, signal))
  if (!("silent" in r)) return r
  // It may be the agent, or the script: neither says that nobody is there.
  if (r.detail) console.warn(`[vdi-reconciler] desktop with VMID ${desktop.vmid} does not say who is signed in: ${codeOnly(r.detail)}`)
  return null
}

async function signOutDesktop(pool: VdiPool, desktop: Prepared): Promise<SignOutAnswer> {
  const linux = desktopSystem(desktop.machineSid) === "linux"
  try {
    if (!(await askGuest(pool, desktop, (target, signal) => signOutCut(target, linux, signal)))) return "connected"
  } catch (e) {
    if (e instanceof LogoffAgentUnavailable) return "silent"
    throw e
  }
  const end = Date.now() + SIGN_OUT_WAIT_MS
  for (;;) {
    const seen = await lookAtDesktop(pool, desktop)
    if (seen?.signedIn === false) return "signed_out"
    if (Date.now() > end) return seen === null ? "silent" : "still_there"
    await sleep(SIGN_OUT_POLL_MS, new AbortController().signal)
  }
}

async function limitRdp(pool: VdiPool, desktop: Prepared, sources: string[], sessions: number): ReturnType<VdiReconcilerDeps["limitRdp"]> {
  const linux = desktopSystem(desktop.machineSid) === "linux"
  return askGuest(pool, desktop, (target, signal) => limitRdpInGuest(target, linux, sources, sessions, signal))
}

async function nodeMemory(pool: VdiPool): Promise<Map<string, number>> {
  const nodes = await readNodeCapacities(pool.connectionId)
  if (!nodes) throw new Error("the cluster does not answer")
  return new Map([...nodes].flatMap(([node, { mem }]) => (mem === null ? [] : [[node, mem] as const])))
}

async function desktopStopped(pool: VdiPool, desktop: DesktopVm): Promise<boolean> {
  return onDesktop(pool, desktop, async (conn, base) => {
    const current = await pveFetch<{ status?: string } | null>(conn, `${base}/status/current`, { signal: AbortSignal.timeout(STATUS_LIMIT_MS) })
    if (typeof current?.status !== "string") throw new Error("vm_status_unreadable")
    if (current.status !== "stopped") return false
    // The desktop is handed out next: a cached "running" would keep a connection from starting it.
    setCachedGuestStatus(pool.connectionId, "qemu", desktop.vmid, "stopped")
    return true
  })
}

/** One question to the guest agent of the desktop. */
function askGuest<T>(pool: VmOwner, desktop: DesktopVm, call: (target: Parameters<typeof windowsState>[0], signal: AbortSignal) => Promise<T>, limitMs = AGENT_CALL_LIMIT_MS): Promise<T> {
  return onDesktop(pool, desktop, conn => call({ conn, node: desktop.node, vmid: desktop.vmid }, AbortSignal.timeout(limitMs)))
}

/**
 * Which system a desktop runs, asked to its agent unless `known` has it. An agent that
 * is too old for the question, or may not answer it, leaves it to the `ostype` of the
 * template, which its clones have too. When nobody says it is pending, never taken for
 * Windows. It runs nothing in the guest, so it may be abandoned early: with its short
 * limit, the calls of a question still fit in the time of one (stepLooks.ts).
 */
async function systemOf(pool: VdiPool, desktop: DesktopVm, known: KnownSystem): Promise<GuestOs> {
  if (known.system) return { status: "ok", type: known.system }
  const told = await askGuest(pool, desktop, guestOs, STATUS_LIMIT_MS)
  if (told.status === "ok") known.system = told.type
  else if (told.detail === "agent_too_old" || told.detail === "agent_refused") {
    const { type } = await templateOs(pool, { retryFailed: true })
    // `other` is also a template that could not be read.
    if (type !== "other") known.system = type
  }
  return known.system ? { status: "ok", type: known.system } : told
}

async function guestState(pool: VdiPool, desktop: DesktopVm, known: KnownSystem): ReturnType<VdiReconcilerDeps["guestState"]> {
  const os = await systemOf(pool, desktop, known)
  if (os.status === "pending") return os
  if (os.type === "windows") return askGuest(pool, desktop, windowsState)
  return os.type === "linux" ? askGuest(pool, desktop, linuxState) : { status: "not_windows" }
}

async function configureGuest(pool: VdiPool, desktop: DesktopVm, known: KnownSystem): ReturnType<VdiReconcilerDeps["configureGuest"]> {
  const os = await systemOf(pool, desktop, known)
  const computerName = desktop.name
  if (os.status === "ok" && os.type === "linux") return askGuest(pool, desktop, (target, signal) => configureLinux(target, { computerName }, signal))
  // Without a domain, users have the account of windowsAccount.ts.
  if (os.status === "ok" && os.type === "windows") return askGuest(pool, desktop, (target, signal) => configureRdp(target, { computerName, managedAccount: pool.domainId === null }, signal))
  return { ok: false, detail: AGENT_SILENT }
}

async function guestIdentity(pool: VdiPool, desktop: DesktopVm, known: KnownSystem): ReturnType<VdiReconcilerDeps["guestIdentity"]> {
  const os = await systemOf(pool, desktop, known)
  if (os.status === "pending") return os
  if (os.type === "windows") return askGuest(pool, desktop, readIdentity)
  return os.type === "linux" ? askGuest(pool, desktop, linuxIdentity) : { status: "pending" }
}

type Listed = { vmid?: number | string; node?: string; type?: string }

/** The guests of the cluster, as Proxmox itself says now. */
async function listedGuests(conn: Parameters<typeof pveFetch>[0]): Promise<Listed[]> {
  const list = await pveFetch<Listed[]>(conn, "/cluster/resources?type=vm")
  // Anything but a list is not an answer, nor is an empty one, as for the reconciler: never read it as "no such VM".
  if (!Array.isArray(list) || list.length === 0) throw new Error("cluster_resources_unreadable")
  return list
}

/** Ask Proxmox itself (not the inventory cache) for one VMID: the node it is expected on, else the cluster. */
export async function guestOnPve(pool: Pick<VdiPool, "tenantId" | "connectionId">, vmid: number, node?: string): Promise<{ node: string; name: string } | null> {
  return runWithBackgroundTenant(pool.tenantId, async () => {
    const conn = await getConnectionById(pool.connectionId)
    if (node) {
      try {
        return { node, name: await nameOnNode(conn, node, vmid) }
      } catch (e) {
        if (!isVmConfigNotFoundError(e)) throw e
      }
    }
    const found = (await listedGuests(conn)).find(r => Number(r.vmid) === vmid && r.type === "qemu")
    return found?.node ? { node: found.node, name: await nameOnNode(conn, found.node, vmid) } : null
  })
}

/**
 * Those of `desktops` whose VM is gone, as Proxmox itself says now. The number may
 * belong to another VM by now; one that does not say its name may still be theirs.
 */
export async function withoutVm(pool: Pick<VdiPool, "tenantId" | "connectionId">, desktops: Array<Pick<VdiDesktop, "id" | "vmid" | "name">>): Promise<string[]> {
  return runWithBackgroundTenant(pool.tenantId, async () => {
    const conn = await getConnectionById(pool.connectionId)
    const nodes = new Map((await listedGuests(conn)).filter(r => r.type === "qemu").map(r => [Number(r.vmid), r.node]))
    const there = async (d: Pick<VdiDesktop, "vmid" | "name">) => {
      if (!nodes.has(d.vmid)) return false
      return (await nameOnNode(conn, nodes.get(d.vmid) ?? "", d.vmid).catch(() => d.name)) === d.name
    }
    const kept = await Promise.all(desktops.map(there))
    return desktops.filter((_d, i) => !kept[i]).map(d => d.id)
  })
}

export function defaultVdiDeps(holder: string): VdiReconcilerDeps {
  const nextVmid = vmidAllocator()
  return {
    licensed: async () => {
      const [{ hasServerFeature }, { Features }] = await Promise.all([import("@/lib/auth/requireEnterprise"), import("@/lib/license/features")])
      return hasServerFeature(Features.VDI)
    },
    acquireLease: () => tryAcquireLease(VDI_RECONCILER_LEASE, holder, VDI_RECONCILER_LEASE_TTL_MS),
    readGuests,
    nextVmid,
    cloneDesktop,
    destroyDesktop,
    guestOnPve,
    startDesktop,
    shutdownDesktop,
    askShutdown,
    stopDesktop,
    desktopStopped,
    signOutDesktop,
    lookAtDesktop,
    limitRdp,
    nodeMemory,
    guestState,
    configureGuest,
    guestIdentity,
    windowsState: (owner, desktop) => askGuest(owner, desktop, windowsState),
    readDomain: (pool, desktop, controller) => askGuest(pool, desktop, (target, signal) => readDomain(target, controller, signal)),
    joinDomain: (pool, desktop, input) => askGuest(pool, desktop, (target, signal) => joinDomain(target, input, signal)),
    renewMachinePassword: (pool, desktop, input) => askGuest(pool, desktop, (target, signal) => renewMachinePassword(target, input, signal)),
    // Read when they are needed: that module reads this one.
    updates: {
      takeAway: async (pool, server, updateId) => (await import("./serverActions")).takeServerAway(pool, server, false, updateId),
      warn: async (...input) => (await import("./serverActions")).warnServer(...input),
      signOut: async (...input) => (await import("./serverActions")).signOutOfServer(...input),
    },
    prepareAppsServer: (pool, desktop) => askGuest(pool, desktop, (target, signal) => prepareAppsServer(target, pool, signal)),
    readServer: (pool, desktop) => askGuest(pool, desktop, (target, signal) => readServer(target, { licenseServer: desktop.licenseServer, ...(readServerRules(desktop.sessionRules) ?? pool) }, signal)),
    signOutCutSessions: (pool, desktop, input) => askGuest(pool, desktop, (target, signal) => signOutCutSessions(target, input, signal)),
    publishApps: (pool, desktop, apps, revision) => askGuest(pool, desktop, (target, signal) => publishApps(target, { apps, revision }, signal)),
    changeServerMembers: (pool, desktop, change) => askGuest(pool, desktop, (target, signal) => changeServerMembers(target, change, signal)),
    desktopAddress: (pool, desktop) => askGuest(pool, desktop, ({ conn, node, vmid }, signal) => desktopAddress(conn, node, vmid, { tenantId: pool.tenantId, networks: pool.desktopNetworks }, signal)),
    builds: {
      ...templateBuildPve,
      startSysprep: (owner, vm, adminPassword) => askGuest(owner, vm, (target, signal) => startSysprep(target, { adminPassword }, signal)),
      sysprepState: (owner, vm) => askGuest(owner, vm, sysprepState),
      // As short as in `systemOf`, whose reason holds here.
      guestOs: (owner, vm) => askGuest(owner, vm, guestOs, STATUS_LIMIT_MS),
      linuxSource: (owner, vm, cloudDrive) => askGuest(owner, vm, (target, signal) => linuxSource(target, { cloudDrive }, signal)),
      startLinuxSeal: (owner, vm, cloudDrive) => askGuest(owner, vm, (target, signal) => startLinuxSeal(target, { cloudDrive }, signal)),
      linuxSealState: (owner, vm) => askGuest(owner, vm, linuxSealState),
    },
    audit: async entry => (await import("@/lib/audit")).audit(entry),
    now: () => new Date(),
  }
}

function unref(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>) {
  if (typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref()
}

/** Start the reconciler: a first pass after a delay, then one per tick. Returns stop(). */
export function startVdiReconciler(options: { tickMs?: number; initialDelayMs?: number; deps?: Partial<VdiReconcilerDeps> } = {}): () => void {
  const holder = `${process.env.PROXCENTER_INSTANCE_ID || os.hostname()}#${process.pid}#${randomUUID().slice(0, 8)}`
  let stopped = false
  let inFlight = false
  let wasLeader = false
  let interval: ReturnType<typeof setInterval> | null = null

  const tick = async () => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      // Fresh deps per pass: the VMID scan is memoised for one pass only.
      const r = await runVdiPass({ ...defaultVdiDeps(holder), ...options.deps })
      wasLeader = r.leader
    } catch (e) {
      console.error("[vdi-reconciler] pass failed:", e)
    } finally {
      inFlight = false
    }
  }

  const first = setTimeout(() => {
    void tick()
    interval = setInterval(() => void tick(), options.tickMs ?? VDI_RECONCILER_TICK_MS)
    unref(interval)
  }, options.initialDelayMs ?? VDI_RECONCILER_INITIAL_DELAY_MS)
  unref(first)

  return () => {
    if (stopped) return
    stopped = true
    clearTimeout(first)
    if (interval) clearInterval(interval)
    if (wasLeader) void releaseLease(VDI_RECONCILER_LEASE, holder).catch(() => {})
  }
}
