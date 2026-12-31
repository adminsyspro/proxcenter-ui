/**
 * What the parts of one reconciler pass share (roadmap#285): its state, the
 * queue of its PVE writes and the lease every write is behind.
 */
import type { VdiDesktop, VdiPool } from "@prisma/client"

import type { AuditLogEntry } from "@/lib/audit"

import type { CappedJob } from "./pveQueue"
import type { ReconcilerGuest, ReconcilerMemory, VdiPassReport, VdiReconcilerDeps } from "./reconciler"

/** PVE writes scheduled per node and per pass. */
export const MAX_JOBS_PER_NODE = 20

export class LeaseLost extends Error {}

export type PoolRow = VdiPool & { desktops: VdiDesktop[] }
export type Guests = Map<number, ReconcilerGuest>
/**
 * `pool`: the one whose cap per node the job counts in; a template build has none.
 * `about`: the desktop or the build, or the clones of the pool.
 */
export type Job = CappedJob<void> & { pool?: VdiPool; about: string; done: (r: PromiseSettledResult<void>) => Promise<void> }

export interface Pass {
  deps: VdiReconcilerDeps
  memory: ReconcilerMemory
  now: Date
  report: VdiPassReport
  taken: Set<number>
  /** Names in use on each connection, in lower case: Windows and DNS do not tell case apart. */
  names: Map<string, Set<string>>
  /** Those of the desktops of each domain, on any connection: a computer's name is unique in its domain. */
  domainNames: Map<string, Set<string>>
  /** Jobs scheduled, per turn (`turnOf`), and jobs of all of them, per node. */
  queued: Map<string, number>
  perNode: Map<string, number>
  poolError: Map<string, string | null>
  refused: Set<string>
  /** Desktops whose preparation this pass found to have failed, and the code. */
  prepFailed: Map<string, string>
  /** Pools that an update is replacing the desktops of. */
  updating: Set<string>
  /** Connections whose Proxmox did not say, in this pass, where a VM to give back is: not asked again. */
  silent: Set<string>
  /** The memory of each node, by connection, asked only when a desktop is to be kept on (sessionRules.ts). */
  nodeMemory: Map<string, Map<string, number>>
  /** What the desktops this pass starts for that reason will take, per connection and node. */
  startedMemory: Map<string, number>
  /** Pools with desktops left off, their node having no memory left for them. */
  memoryShort: Set<string>
  jobs: Job[]
  /** When the first job was started, once one was. */
  startedAt?: number
  leaseLost: boolean
}

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
export const safeAudit = (pass: Pass, entry: AuditLogEntry) => pass.deps.audit(entry).catch(() => undefined)

/** Is the guest under the desktop's VMID still that desktop, for the inventory cache? To schedule and to judge, never a proof for a write. */
export const isOurs = (d: Pick<VdiDesktop, "vmid" | "name">, guests: Guests) => guests.get(d.vmid)?.name === d.name
/** The node the cache has the desktop's VM on, undefined when it does not show it. */
export const cachedNode = (d: Pick<VdiDesktop, "vmid" | "name">, guests: Guests) => (isOurs(d, guests) ? guests.get(d.vmid)!.node : undefined)

/** Whose turn a job is on its node: a pool may be served on one node, and not on another. */
export const turnOf = (job: Job) => `${job.pool?.id ?? job.about}@${job.node}`

/** One more of `key`, unless there are MAX_JOBS_PER_NODE already. */
export function takePlace(places: Map<string, number>, key: string): boolean {
  const n = places.get(key) ?? 0
  if (n >= MAX_JOBS_PER_NODE) return false
  places.set(key, n + 1)
  return true
}

/** Those of all the pools are limited once they are in the order of their turns (runJobs). */
export function schedule(pass: Pass, job: Job): boolean {
  if (!takePlace(pass.queued, turnOf(job))) return false
  pass.jobs.push(job)
  return true
}

/** Still the leader? Once lost, lost for the whole pass. */
export async function holdsLease(pass: Pass): Promise<boolean> {
  if (!pass.leaseLost && !(await pass.deps.acquireLease())) pass.leaseLost = true
  return !pass.leaseLost
}

/** Before any PVE write. */
export async function holdLease(pass: Pass) {
  if (!(await holdsLease(pass))) throw new LeaseLost("lease lost")
}
