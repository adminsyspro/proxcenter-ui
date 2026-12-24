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
export type Job = CappedJob<void> & { pool: VdiPool; done: (r: PromiseSettledResult<void>) => Promise<void> }

export interface Pass {
  deps: VdiReconcilerDeps
  memory: ReconcilerMemory
  now: Date
  report: VdiPassReport
  taken: Set<number>
  perNode: Map<string, number>
  poolError: Map<string, string | null>
  refused: Set<string>
  /** Pools with a desktop whose host key read failed in this pass, and its code. */
  hostKeyFailed: Map<string, string>
  jobs: Job[]
  leaseLost: boolean
}

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
export const safeAudit = (pass: Pass, entry: AuditLogEntry) => pass.deps.audit(entry).catch(() => undefined)

/** Is the guest under the desktop's VMID still that desktop? */
export const isOurs = (d: Pick<VdiDesktop, "vmid" | "name">, guests: Guests) => guests.get(d.vmid)?.name === d.name

export function schedule(pass: Pass, job: Job): boolean {
  const n = pass.perNode.get(job.node) ?? 0
  if (n >= MAX_JOBS_PER_NODE) return false
  pass.perNode.set(job.node, n + 1)
  pass.jobs.push(job)
  return true
}

/** Before any PVE write: still the leader? */
export async function holdLease(pass: Pass) {
  if (pass.leaseLost || !(await pass.deps.acquireLease())) {
    pass.leaseLost = true
    throw new LeaseLost("lease lost")
  }
}
