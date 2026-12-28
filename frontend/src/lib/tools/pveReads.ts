/**
 * How a catalog tool reads Proxmox: one shared cache, and a budget when the
 * consumer sets one.
 *
 * The in-app assistant bounds its reads per question. The MCP endpoint
 * (roadmap#284) has no question to count on: an external agent may loop, and
 * several of these reads hold one of the three pvedaemon workers of a node. It
 * hands the tools a budget per token and per cluster (`ToolContext.pveBudget`).
 *
 * The budget is asked for a whole group of reads, before the first one
 * leaves: refused in the middle of a fan-out, a tool would answer "no Ceph" or
 * "not available" for what it simply did not ask.
 */

import { getConnectionById, type PveConn } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'

import type { ToolContext } from './types'

const cache = new Map<string, { at: number; ttlMs: number; value: Promise<unknown> }>()
const CACHE_MAX_ENTRIES = 600

/** How long a live reading (Ceph, host sheet, storage) is shared. */
export const LIVE_READ_TTL_MS = 60_000

/** The storage list of a cluster, asked by the ranking and the forecast alike. */
export const STORAGE_RESOURCES_PATH = '/cluster/resources?type=storage'

/** Test hook: the cache is module state. */
export function clearPveReads() {
  cache.clear()
}

/** Whether `key` was read less than `ttlMs` ago: asking it again costs nothing. */
export function isFresh(key: string, ttlMs: number): boolean {
  const hit = cache.get(key)

  return Boolean(hit && Date.now() - hit.at < ttlMs)
}

/** The value of `key`, loaded once: a read in flight is shared, a failed one is not kept. */
export function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key)

  if (hit && Date.now() - hit.at < ttlMs) return hit.value as Promise<T>

  // The update list of a host weighs far more than a status: nothing outlives its use.
  for (const [k, entry] of cache) if (Date.now() - entry.at >= entry.ttlMs) cache.delete(k)

  const value = load()

  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value

    if (oldest !== undefined) cache.delete(oldest)
  }

  cache.set(key, { at: Date.now(), ttlMs, value })
  value.catch(() => {
    if (cache.get(key)?.value === value) cache.delete(key)
  })

  return value
}

/** The tenant is part of the key: two tenants never share a reading. */
export const pveReadKey = (ctx: ToolContext, connId: string, path: string) => `${ctx.tenantId}|${connId}|${path}`

/**
 * GETs of one cluster made together, in the order of `paths`, each one from
 * the cache when it is there. Rejects, with nothing sent, when the budget does
 * not cover the ones that are not, or when the connection cannot be loaded;
 * otherwise every read settles on its own.
 */
export async function readPve(
  ctx: ToolContext,
  connId: string,
  paths: string[],
  ttlMs: number = LIVE_READ_TTL_MS
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Proxmox answers, shaped by each tool
): Promise<PromiseSettledResult<any>[]> {
  const missing = paths.filter(path => !isFresh(pveReadKey(ctx, connId, path), ttlMs)).length

  if (missing > 0) ctx.pveBudget?.reserve(connId, missing)

  const connection = (): Promise<PveConn> => getConnectionById(connId, ctx.tenantId)
  const conn = missing > 0 ? await connection() : null

  return Promise.allSettled(
    paths.map(path =>
      cached(pveReadKey(ctx, connId, path), ttlMs, async () => pveFetch<unknown>(conn ?? (await connection()), path))
    )
  )
}
