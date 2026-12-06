// Load of the VDI desktops over time (roadmap#285): the Proxmox RRD of every
// desktop of the caller's tenant, summed per timestamp. Each desktop is read on
// its pool's connection; a read that fails is skipped and counted.
import { prisma } from "@/lib/db/prisma"
import { getConnectionById } from "@/lib/connections/getConnection"
import { pveFetch } from "@/lib/proxmox/client"
import { runWithBackgroundTenant } from "@/lib/tenant/background"

import type { ReconcilerGuest } from "./reconciler"
import { readGuests } from "./reconcilerRuntime"

export type LoadTimeframe = "hour" | "day" | "week"
export const LOAD_TIMEFRAMES: readonly LoadTimeframe[] = ["hour", "day", "week"]

export type RrdRow = { time: number; cpu?: number | null; maxcpu?: number | null; mem?: number | null }
export type LoadPoint = { time: number; vcpu: number; memBytes: number }
export type VdiLoadHistory = { timeframe: LoadTimeframe; points: LoadPoint[]; desktops: number; missing: number }
export type LoadDeps = {
  rrdOf: (connectionId: string, node: string, vmid: number, timeframe: LoadTimeframe) => Promise<RrdRow[]>
  /** Inventory cache of a connection (no Proxmox call); gives the node a desktop runs on now. */
  guestsOf?: (connectionId: string) => Promise<Map<number, ReconcilerGuest> | null>
}

/** At most this many rrddata reads in flight on one connection. */
export const LOAD_READS_PER_CONNECTION = 6
export const LOAD_CACHE_MS = 120_000

/** `at` is null while the computation runs, then the instant it finished. */
const cache = new Map<string, { at: number | null; value: Promise<VdiLoadHistory> }>()

/** Desktops with a VM worth reading: a provisioning, deleting or error one is not. */
const READ_STATES = ["ready", "assigned", "in_use"]

// One counter per connection, shared by every call and tenant: the cap holds for the connection, not for a call.
const gates = new Map<string, { active: number; waiting: (() => void)[] }>()

async function withConnectionSlot<T>(connectionId: string, job: () => Promise<T>): Promise<T> {
  const gate = gates.get(connectionId) ?? { active: 0, waiting: [] }
  gates.set(connectionId, gate)
  if (gate.active >= LOAD_READS_PER_CONNECTION) await new Promise<void>(resolve => gate.waiting.push(resolve))
  else gate.active++
  try {
    return await job()
  } finally {
    // Hand the slot over to the next waiter, or free it.
    const next = gate.waiting.shift()
    if (next) next()
    else {
      gate.active--
      if (gate.active === 0 && gate.waiting.length === 0) gates.delete(connectionId)
    }
  }
}

export function resetVdiLoadCache(): void {
  cache.clear()
}

export function isLoadTimeframe(v: unknown): v is LoadTimeframe {
  return typeof v === "string" && (LOAD_TIMEFRAMES as readonly string[]).includes(v)
}

export async function pveRrdOf(connectionId: string, node: string, vmid: number, timeframe: LoadTimeframe, tenantId: string): Promise<RrdRow[]> {
  return runWithBackgroundTenant(tenantId, async () => {
    const conn = await getConnectionById(connectionId)
    const rows = await pveFetch<RrdRow[]>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/rrddata?timeframe=${timeframe}&cf=AVERAGE`)
    return Array.isArray(rows) ? rows : []
  })
}

async function compute(user: { tenantId: string }, timeframe: LoadTimeframe, rrdOf: LoadDeps["rrdOf"], guestsOf: NonNullable<LoadDeps["guestsOf"]>): Promise<VdiLoadHistory> {
  const pools = await prisma.vdiPool.findMany({
    where: { tenantId: user.tenantId },
    select: { connectionId: true, desktops: { where: { state: { in: READ_STATES } }, select: { vmid: true, node: true } } },
  })
  // The recorded node is only refreshed by a broker connect: after a migration the inventory knows better (and the old node may be the one that is down).
  const guestMaps = new Map(await Promise.all([...new Set(pools.map(p => p.connectionId))].map(async id => [id, await guestsOf(id).catch(() => null)] as const)))
  const byTime = new Map<number, { vcpu: number; memBytes: number }>()
  let desktops = 0
  let missing = 0

  const jobs: Promise<void>[] = []
  for (const pool of pools) {
    for (const d of pool.desktops) {
      desktops++
      jobs.push(withConnectionSlot(pool.connectionId, async () => {
        let rows: RrdRow[]
        try {
          rows = await rrdOf(pool.connectionId, guestMaps.get(pool.connectionId)?.get(d.vmid)?.node ?? d.node, d.vmid, timeframe)
        } catch {
          missing++
          return
        }
        for (const r of rows) {
          const time = Number(r?.time)
          const cpu = r?.cpu == null ? null : Number(r.cpu)
          const maxcpu = r?.maxcpu == null ? null : Number(r.maxcpu)
          const mem = r?.mem == null ? null : Number(r.mem)
          const hasCpu = cpu !== null && maxcpu !== null && Number.isFinite(cpu) && Number.isFinite(maxcpu)
          const hasMem = mem !== null && Number.isFinite(mem)
          if (!Number.isFinite(time) || (!hasCpu && !hasMem)) continue
          const acc = byTime.get(time) ?? { vcpu: 0, memBytes: 0 }
          if (hasCpu) acc.vcpu += cpu! * maxcpu!
          if (hasMem) acc.memBytes += mem!
          byTime.set(time, acc)
        }
      }))
    }
  }
  await Promise.all(jobs)

  const points = [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([time, v]) => ({ time, vcpu: Math.round(v.vcpu * 1000) / 1000, memBytes: Math.round(v.memBytes) }))
  return { timeframe, points, desktops, missing }
}

export function vdiLoadHistory(user: { tenantId: string }, timeframe: LoadTimeframe, deps?: LoadDeps): Promise<VdiLoadHistory> {
  const key = `${user.tenantId}:${timeframe}`
  const hit = cache.get(key)
  if (hit && (hit.at === null || Date.now() - hit.at < LOAD_CACHE_MS)) return hit.value
  const rrdOf = deps?.rrdOf ?? ((c: string, n: string, v: number, tf: LoadTimeframe) => pveRrdOf(c, n, v, tf, user.tenantId))
  const value = compute(user, timeframe, rrdOf, deps?.guestsOf ?? readGuests)
  const entry = { at: null as number | null, value }
  cache.set(key, entry)
  // The two minutes count from the end of the computation; a failed one (database) must not stay cached.
  value.then(() => { entry.at = Date.now() }, () => { if (cache.get(key)?.value === value) cache.delete(key) })
  return value
}
