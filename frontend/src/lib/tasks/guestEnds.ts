// src/lib/tasks/guestEnds.ts
//
// Proxmox gives a VMID again once its guest is deleted, and the task index
// knows tasks by VMID only: the new guest would come with the tasks of the one
// it replaces, a neighbour's on a shared cluster. For a vDC tenant, a task
// that started no later than the last deletion of its VMID belongs to a guest
// that is gone. The deletion is read rather than the creation date: a
// container has none, a clone and a restore keep the one of their source.

import { mapWithConcurrency, PVEPROXY_CONCURRENCY } from '@/lib/inventory/concurrency'
import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'
import { getCurrentTenantId } from '@/lib/tenant'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'

/** Start (Unix seconds) of the last deletion of each VMID. */
export type GuestEnds = ReadonlyMap<number, number>

type TaskRow = { id?: string; type?: string; status?: string; starttime?: number }

const DESTROY_TASKS = ['qmdestroy', 'vzdestroy'] as const
const TASK_LIMIT = 1000
const TIMEOUT_MS = 10_000
/** The Events page and the task drawers poll: two reads per node at most this often. */
const TTL_MS = 30_000

const cache = new Map<string, { at: number; ends: Promise<GuestEnds> }>()
/** What was read so far: a deletion stays true while the node that logged it is down. */
const known = new Map<string, GuestEnds>()

const later = (a: GuestEnds, b: GuestEnds): Map<number, number> => {
  const out = new Map(a)
  for (const [vmid, end] of b) out.set(vmid, Math.max(end, out.get(vmid) ?? 0))
  return out
}

/** The deletions among `rows`, added to `from`. */
export function collectGuestEnds(rows: readonly TaskRow[], from: GuestEnds = new Map()): GuestEnds {
  const ends = new Map(from)
  for (const row of rows) {
    if (!(DESTROY_TASKS as readonly string[]).includes(row?.type ?? '')) continue
    const vmid = Number(row?.id)
    const start = Number(row?.starttime)
    if (!Number.isInteger(vmid) || vmid <= 0 || !Number.isFinite(start) || start <= 0) continue
    // Refused or failed: the guest is still there.
    if (row.status !== 'OK' && !row.status?.startsWith('WARNINGS')) continue
    if (start > (ends.get(vmid) ?? 0)) ends.set(vmid, start)
  }
  return ends
}

async function readGuestEnds(conn: ProxmoxClientOptions): Promise<GuestEnds> {
  const nodes = await pveFetch<{ node: string; status?: string }[]>(conn, '/nodes', {}, { timeoutMs: TIMEOUT_MS })
  const reads = (Array.isArray(nodes) ? nodes : [])
    .filter(n => n.status !== 'offline')
    .flatMap(n => DESTROY_TASKS.map(type => `/nodes/${encodeURIComponent(n.node)}/tasks?typefilter=${type}&source=archive&limit=${TASK_LIMIT}`))

  const rows: TaskRow[] = []
  await mapWithConcurrency(reads, PVEPROXY_CONCURRENCY, async path => {
    try {
      const found = await pveFetch<TaskRow[]>(conn, path, {}, { timeoutMs: TIMEOUT_MS })
      if (Array.isArray(found)) rows.push(...found)
    } catch { /* a node that does not answer hides its own deletions only */ }
  })
  return collectGuestEnds(rows)
}

/** Rejects when the cluster was never read: a tenant's list is then not shown rather than guessed. */
export function loadGuestEnds(conn: ProxmoxClientOptions, connectionId: string, now = Date.now()): Promise<GuestEnds> {
  const hit = cache.get(connectionId)
  if (hit && now - hit.at < TTL_MS) return hit.ends

  const before = known.get(connectionId)
  const ends = readGuestEnds(conn).then(
    read => {
      const merged = before ? later(before, read) : read
      known.set(connectionId, merged)
      return merged
    },
    e => {
      if (before) return before
      throw e
    },
  )
  cache.set(connectionId, { at: now, ends })
  ends.catch(() => { if (cache.get(connectionId)?.ends === ends) cache.delete(connectionId) })
  return ends
}

/** The deletions to judge a task list with, null when the caller is not a vDC tenant: it reads the whole history. */
export async function tenantGuestEnds(conn: ProxmoxClientOptions, connectionId: string, tenantId?: string): Promise<GuestEnds | null> {
  const infra = await getTenantInfrastructureScope(tenantId ?? await getCurrentTenantId(), { ignoreVdcContext: true })
  return infra.kind === 'iaas' ? loadGuestEnds(conn, connectionId) : null
}

/** Whether a task is one of a guest deleted since, whose VMID was given again. */
export function isFormerGuestTask(ends: GuestEnds | null | undefined, vmid: unknown, starttime: unknown): boolean {
  const end = ends?.get(Number(vmid))
  return end !== undefined && Number(starttime) <= end
}
