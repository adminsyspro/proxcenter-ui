/**
 * System of a pool's desktops (roadmap#285), from the template's PVE
 * `ostype`: read once per pool and kept TEMPLATE_OS_TTL_MS, so "My desktops"
 * shows the right logo without a PVE call per page view. A failed read is
 * remembered for TEMPLATE_OS_FAILURE_TTL_MS only, and not at all by a caller
 * that decides something on the answer (retryFailed).
 */
import type { VdiPool } from "@prisma/client"

import { getConnectionById } from "@/lib/connections/getConnection"
import { pveFetch } from "@/lib/proxmox/client"
import { runWithBackgroundTenant } from "@/lib/tenant/background"

export type DesktopOs = { type: "windows" | "linux" | "other"; name: string | null }

const TEMPLATE_OS_TTL_MS = 10 * 60_000
export const TEMPLATE_OS_FAILURE_TTL_MS = 30_000
/** `os` is null for a read that failed. */
const cache = new Map<string, { os: DesktopOs | null; at: number }>()
export const UNKNOWN_OS: DesktopOs = { type: "other", name: null }

export function clearTemplateOsCache() {
  cache.clear()
}

export function osFromPveType(ostype: string | undefined): DesktopOs {
  const t = String(ostype ?? "").toLowerCase()
  if (t.startsWith("win") || ["wxp", "w2k", "w2k3", "w2k8", "wvista"].includes(t)) return { type: "windows", name: "Windows" }
  if (t === "l24" || t === "l26") return { type: "linux", name: "Linux" }
  return { type: "other", name: null }
}

export async function templateOs(
  pool: Pick<VdiPool, "tenantId" | "connectionId" | "templateVmid" | "templateNode">,
  opts: { retryFailed?: boolean } = {},
): Promise<DesktopOs> {
  const key = `${pool.connectionId}:${pool.templateVmid}`
  const hit = cache.get(key)
  if (hit?.os && Date.now() - hit.at < TEMPLATE_OS_TTL_MS) return hit.os
  if (hit && !hit.os && !opts.retryFailed && Date.now() - hit.at < TEMPLATE_OS_FAILURE_TTL_MS) return UNKNOWN_OS
  try {
    const os = await runWithBackgroundTenant(pool.tenantId, async () => {
      const conn = await getConnectionById(pool.connectionId)
      const cfg = await pveFetch<{ ostype?: string }>(conn, `/nodes/${encodeURIComponent(pool.templateNode)}/qemu/${pool.templateVmid}/config`)
      return osFromPveType(cfg?.ostype)
    })
    cache.set(key, { os, at: Date.now() })
    return os
  } catch {
    // A read that failed late does not erase what another one found meanwhile.
    const now = cache.get(key)
    if (!now?.os || Date.now() - now.at >= TEMPLATE_OS_TTL_MS) cache.set(key, { os: null, at: Date.now() })
    return UNKNOWN_OS
  }
}

/** A hung PVE never holds the answer longer than this. */
const OS_TIMEOUT_MS = 4_000

/** templateOs, or unknown when it is too slow. */
export async function osWithin(pool: Parameters<typeof templateOs>[0]): Promise<DesktopOs> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<DesktopOs>(resolve => { timer = setTimeout(() => resolve(UNKNOWN_OS), OS_TIMEOUT_MS) })
  try {
    return await Promise.race([templateOs(pool), timeout])
  } finally {
    clearTimeout(timer)
  }
}
