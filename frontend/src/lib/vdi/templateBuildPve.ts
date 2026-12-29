/**
 * The Proxmox calls of a template build (roadmap#285), but for those it shares
 * with the desktops (reconcilerRuntime.ts). Each one goes through the connection
 * under the tenant its caller names.
 */
import { refreshCachedGuests } from "@/lib/cache/guestSetRefresh"
import { tokenIdOf } from "@/lib/connections/check/privilegeMap"
import { getConnectionById } from "@/lib/connections/getConnection"
import { pveFetch } from "@/lib/proxmox/client"
import { parseUpid } from "@/lib/proxmox/upid"
import { runWithBackgroundTenant } from "@/lib/tenant/background"
import { provisioningState } from "@/lib/vdc/guestProvisioning"
import { releaseAllocationsForVm } from "@/lib/vdc/ipam"

import type { CopyOnPve, TaskState, TemplateBuildDeps, VmOwner } from "./templateBuild"
import type { VmConfig } from "./templateBuildCopy"

const READ = { timeoutMs: 15_000 }
/** A change of the config waits for the lock of the VM. */
const WRITE = { timeoutMs: 30_000 }
/** What the system is given to shut down, in seconds. Without `forceStop`, the task then fails and the VM stays on. */
const SHUTDOWN_SECONDS = "300"

type Conn = Awaited<ReturnType<typeof getConnectionById>>
export type VmRow = { vmid: number; node: string; type: string; name: string; status: string; template: boolean; pool: string | null }

export const onConnection = <T>(owner: VmOwner, fn: (conn: Conn) => Promise<T>): Promise<T> =>
  runWithBackgroundTenant(owner.tenantId, async () => fn(await getConnectionById(owner.connectionId)))

export const vmPath = (node: string, vmid: number) => `/nodes/${encodeURIComponent(node)}/qemu/${vmid}`
const taskPath = (upid: string) => `/nodes/${encodeURIComponent(parseUpid(upid)?.node ?? "")}/tasks/${encodeURIComponent(upid)}`
const form = (method: "POST" | "PUT", params: Record<string, string> = {}) =>
  ({ method, headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() })

/** The status Proxmox answered with, or undefined when it did not answer. */
export const answeredStatus = (e: unknown): number | undefined => {
  const status = (e as { statusCode?: unknown } | null)?.statusCode
  return typeof status === "number" ? status : undefined
}

/** Every guest of the cluster, asked to Proxmox itself, not to the inventory cache. */
export async function clusterVms(conn: Conn): Promise<VmRow[]> {
  const list = await pveFetch<Array<Record<string, unknown>>>(conn, "/cluster/resources?type=vm", {}, READ)
  // Anything but a list is not an answer: never read it as "no such VM".
  if (!Array.isArray(list)) throw new Error("cluster_resources_unreadable")
  return list.filter(r => r.node).map(r => ({
    vmid: Number(r.vmid), node: String(r.node), type: String(r.type), name: String(r.name ?? ""), status: String(r.status ?? ""),
    template: Number(r.template) === 1, pool: r.pool ? String(r.pool) : null,
  }))
}

export async function vmStatus(conn: Conn, node: string, vmid: number): Promise<string> {
  const current = await pveFetch<{ status?: string } | null>(conn, `${vmPath(node, vmid)}/status/current`, {}, READ)
  if (typeof current?.status !== "string") throw new Error("vm_status_unreadable")
  return current.status
}

/** `current`: what a running VM runs with, without the changes that wait for its next start. */
export async function vmConfig(conn: Conn, node: string, vmid: number, current = false): Promise<VmConfig> {
  const config = await pveFetch<VmConfig | null>(conn, `${vmPath(node, vmid)}/config${current ? "?current=1" : ""}`, {}, READ)
  if (!config || typeof config !== "object") throw new Error("vm_config_unreadable")
  return config
}

const copyOnPve = (owner: VmOwner, vmid: number): Promise<CopyOnPve | null> => onConnection(owner, async conn => {
  const found = (await clusterVms(conn)).find(v => v.vmid === vmid)
  if (!found) return null
  // A container took the VMID: a VM of nobody we know, and its config is not read.
  if (found.type !== "qemu") return { node: found.node, status: found.status, config: {} }
  const status = await vmStatus(conn, found.node, vmid)
  return { node: found.node, status, config: await vmConfig(conn, found.node, vmid, status !== "stopped") }
})

const taskState = (owner: VmOwner, upid: string): Promise<TaskState | null> => onConnection(owner, async conn => {
  try {
    const task = await pveFetch<{ status?: string; exitstatus?: string } | null>(conn, `${taskPath(upid)}/status`, {}, READ)
    if (task?.status === "running") return { running: true }
    if (task?.status === "stopped") return { running: false, exitstatus: String(task.exitstatus ?? "") }
  } catch (e) {
    if (answeredStatus(e) === 400 && /no such task/i.test(String((e as Error).message))) return null
    throw e
  }
  throw new Error("task_status_unreadable")
})

type GuestTask = { upid: string; type: string; start: number; ended: boolean }

/** The tasks of a guest on a node: all of them, those from a time of the node on, or those that run. */
async function tasksOf(conn: Conn, node: string, vmid: number, which: { source: "all"; since?: string } | { source: "active" }): Promise<GuestTask[]> {
  const query = new URLSearchParams({ vmid: String(vmid), limit: "50", ...which })
  const tasks = await pveFetch<Array<{ upid?: string; type?: string; starttime?: number; endtime?: number }>>(conn, `/nodes/${encodeURIComponent(node)}/tasks?${query}`, {}, READ)
  if (!Array.isArray(tasks)) throw new Error("tasks_unreadable")
  return tasks.map(t => ({ upid: String(t.upid), type: String(t.type), start: Number(t.starttime), ended: !!t.endtime }))
}

const cloneRuns: TemplateBuildDeps["cloneRuns"] = (owner, source) => onConnection(owner, async conn =>
  // The list of the active ones also has those that just ended.
  (await tasksOf(conn, source.node, source.vmid, { source: "active" })).some(t => t.type === "qmclone" && !t.ended))

/** The tasks after which a VM runs from its beginning, or from an older state: a snapshot, or a backup put back over it. */
const STARTS = /^(qmstart|qmreboot|qmreset|qmrollback|qmrestore)$/

const startedFrom: TemplateBuildDeps["startedFrom"] = (owner, node, vmid, time) => onConnection(owner, async conn =>
  (await tasksOf(conn, node, vmid, { source: "all", since: String(time) })).some(t => STARTS.test(t.type)))

/** The type of a task, and the whole account that asked for it: `root@pam` for a person, `root@pam!name` for a token. */
const TASK = /^UPID:(?:[^\s:]+:){4}([^:]+):[^:]*:([^:]+):$/

const latestFirst = (tasks: GuestTask[]) => [...tasks].sort((a, b) => b.start - a.start)

const lastStart: TemplateBuildDeps["lastStart"] = (owner, vm) => onConnection(owner, async conn =>
  latestFirst(await tasksOf(conn, vm.node, vm.vmid, { source: "all" })).find(t => STARTS.test(t.type))?.upid ?? null)

const sinceStart: TemplateBuildDeps["sinceStart"] = (owner, vm, start) => onConnection(owner, async conn => {
  // Not the start of a VM: under HA, a shutdown is a request to its manager, which may force it.
  if (!STARTS.test(TASK.exec(start)?.[1] ?? "")) return { restarted: true, shutdown: null }
  const tasks = latestFirst(await tasksOf(conn, vm.node, vm.vmid, { source: "all" }))
  const that = tasks.find(t => t.upid === start)
  // On another node, or among more tasks than are listed: what was not that start came after it.
  const from = that?.start ?? 0
  const ours = (t: GuestTask) => TASK.exec(t.upid)?.[2] === tokenIdOf(conn.apiToken)
  return {
    restarted: tasks.some(t => STARTS.test(t.type) && t !== that && t.start >= from),
    shutdown: (that && tasks.findLast(t => t.type === "qmshutdown" && t.start > from && ours(t))?.upid) ?? null,
  }
})

const lastShutdown: TemplateBuildDeps["lastShutdown"] = (owner, vm) => onConnection(owner, async conn => {
  const tasks = latestFirst(await tasksOf(conn, vm.node, vm.vmid, { source: "all" }))
  const started = tasks.find(t => STARTS.test(t.type))
  // Before its last start, or without one: the task of another VM that had this VMID, for all we know.
  return tasks.find(t => t.type === "qmshutdown" && started && t.start > started.start)?.upid ?? null
})

/** All but what is asked of the system of the copy. */
export const templateBuildPve: Omit<TemplateBuildDeps, "startSysprep" | "sysprepState" | "guestOs" | "linuxSource" | "startLinuxSeal" | "linuxSealState"> = {
  taskState,
  copyOnPve,
  cloneRuns,
  startedFrom,
  lastStart,
  sinceStart,
  lastShutdown,
  // The agent of the copy is on, so Proxmox goes through it.
  shutdownCopy: (owner, vm) => onConnection(owner, async conn => String((await pveFetch<string | null>(conn, `${vmPath(vm.node, vm.vmid)}/status/shutdown`, form("POST", { timeout: SHUTDOWN_SECONDS }), WRITE)) ?? "")),
  stopTask: (owner, upid) => onConnection(owner, async conn => { await pveFetch(conn, taskPath(upid), { method: "DELETE" }) }),
  changeCopy: (owner, vm, change) => onConnection(owner, async conn => { await pveFetch(conn, `${vmPath(vm.node, vm.vmid)}/config`, form("PUT", change), WRITE) }),
  convertCopy: (owner, vm) => onConnection(owner, async conn => String((await pveFetch<string | null>(conn, `${vmPath(vm.node, vm.vmid)}/template`, form("POST"), WRITE)) ?? "")),
  provisioning: (connectionId, vmid) => provisioningState(connectionId, String(vmid))?.state === "running",
  // The pool dialog offers the templates of the cached inventory.
  templateMade: owner => onConnection(owner, conn => refreshCachedGuests(owner.connectionId, conn)),
  // A VM created later with this VMID must not inherit its addresses.
  copyGone: async (owner, vmid) => { await releaseAllocationsForVm(owner.connectionId, vmid) },
}
