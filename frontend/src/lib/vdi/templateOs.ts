/**
 * System of a pool's desktops (roadmap#285), from the template's PVE
 * `ostype`: read once per pool and kept TEMPLATE_OS_TTL_MS, so "My desktops"
 * shows the right logo without a PVE call per page view.
 */
import type { VdiPool } from "@prisma/client"

import { getConnectionById } from "@/lib/connections/getConnection"
import { pveFetch } from "@/lib/proxmox/client"
import { runWithBackgroundTenant } from "@/lib/tenant/background"

export type DesktopOs = { type: "windows" | "linux" | "other"; name: string | null }

const TEMPLATE_OS_TTL_MS = 10 * 60_000
const cache = new Map<string, { os: DesktopOs; at: number }>()

export function clearTemplateOsCache() {
  cache.clear()
}

export function osFromPveType(ostype: string | undefined): DesktopOs {
  const t = String(ostype ?? "").toLowerCase()
  if (t.startsWith("win") || t === "w2k" || t === "wxp" || t === "wvista") return { type: "windows", name: "Windows" }
  if (t === "l24" || t === "l26") return { type: "linux", name: "Linux" }
  return { type: "other", name: null }
}

export async function templateOs(pool: Pick<VdiPool, "id" | "tenantId" | "connectionId" | "templateVmid" | "templateNode">): Promise<DesktopOs> {
  const key = `${pool.connectionId}:${pool.templateVmid}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < TEMPLATE_OS_TTL_MS) return hit.os
  try {
    const os = await runWithBackgroundTenant(pool.tenantId, async () => {
      const conn = await getConnectionById(pool.connectionId)
      const cfg = await pveFetch<{ ostype?: string }>(conn, `/nodes/${encodeURIComponent(pool.templateNode)}/qemu/${pool.templateVmid}/config`)
      return osFromPveType(cfg?.ostype)
    })
    cache.set(key, { os, at: Date.now() })
    return os
  } catch {
    return { type: "other", name: null }
  }
}
