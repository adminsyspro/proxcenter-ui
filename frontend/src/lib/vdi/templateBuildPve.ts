/**
 * The Proxmox calls of a template build (roadmap#285), but for those it shares
 * with the desktops (reconcilerRuntime.ts). Each one goes through the connection
 * under the tenant its caller names.
 */
import { refreshCachedGuests } from "@/lib/cache/guestSetRefresh"
import { getConnectionById } from "@/lib/connections/getConnection"
import { pveFetch } from "@/lib/proxmox/client"
import { parseUpid } from "@/lib/proxmox/upid"
import { runWithBackgroundTenant } from "@/lib/tenant/background"
import { provisioningState } from "@/lib/vdc/guestProvisioning"
import { releaseAllocationsForVm } from "@/lib/vdc/ipam"

import type { BuildVm, CopyOnPve, TaskState, TemplateBuildDeps, VmOwner } from "./templateBuild"
import type { VmConfig } from "./templateBuildCopy"

const READ = { timeoutMs: 15_000 }
/** A change of the config waits for the lock of the VM. */
const WRITE = { timeoutMs: 30_000 }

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

/** The tasks by which someone turns a VM off, or brings an older state of it back. */
const STOPPED_BY_HAND = /^(qmstop|qmshutdown|qmreboot|qmreset|qmrollback|hastop)$/

const stoppedByHand = (owner: VmOwner, vm: BuildVm, since: Date): Promise<boolean> => onConnection(owner, async conn => {
  const query = new URLSearchParams({ vmid: String(vm.vmid), since: String(Math.floor(since.getTime() / 1000)), limit: "50", source: "all" })
  const tasks = await pveFetch<Array<{ type?: string }>>(conn, `/nodes/${encodeURIComponent(vm.node)}/tasks?${query}`, {}, READ)
  if (!Array.isArray(tasks)) throw new Error("tasks_unreadable")
  return tasks.some(t => STOPPED_BY_HAND.test(String(t.type)))
})

export const templateBuildPve: Omit<TemplateBuildDeps, "startSysprep" | "sysprepFailure"> = {
  taskState,
  copyOnPve,
  stoppedByHand,
  stopTask: (owner, upid) => onConnection(owner, async conn => { await pveFetch(conn, taskPath(upid), { method: "DELETE" }) }),
  changeCopy: (owner, vm, change) => onConnection(owner, async conn => { await pveFetch(conn, `${vmPath(vm.node, vm.vmid)}/config`, form("PUT", change), WRITE) }),
  convertCopy: (owner, vm) => onConnection(owner, async conn => String((await pveFetch<string | null>(conn, `${vmPath(vm.node, vm.vmid)}/template`, form("POST"), WRITE)) ?? "")),
  provisioning: (connectionId, vmid) => provisioningState(connectionId, String(vmid))?.state === "running",
  // The pool dialog offers the templates of the cached inventory.
  templateMade: owner => onConnection(owner, conn => refreshCachedGuests(owner.connectionId, conn)),
  // A VM created later with this VMID must not inherit its addresses.
  copyGone: async (owner, vmid) => { await releaseAllocationsForVm(owner.connectionId, vmid) },
}
