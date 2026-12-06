/**
 * Display and sound of a template (roadmap#285), from its PVE config: the pool
 * dialog warns when SPICE is offered on a display that is not QXL and tells
 * when the desktop will have no sound. Read-only, kept TEMPLATE_DISPLAY_TTL_MS
 * so the dialog does not call PVE once per template per opening.
 */
import { getConnectionById } from "@/lib/connections/getConnection"
import { pveFetch } from "@/lib/proxmox/client"
import { DEFAULT_TENANT_ID } from "@/lib/tenant"
import { runWithBackgroundTenant } from "@/lib/tenant/background"

/** The `vga` and `audio0` values of the template config, null when the config does not set them. */
export type TemplateDisplay = { vga: string | null; audio0: string | null }

const TEMPLATE_DISPLAY_TTL_MS = 60_000
/** A failed read is remembered this long, so a cluster that is down costs one PVE call per template, not one per dialog opening. */
export const TEMPLATE_DISPLAY_FAILURE_TTL_MS = 30_000
/** A hung PVE never holds the options answer longer than this. */
export const TEMPLATE_DISPLAY_TIMEOUT_MS = 4_000
const cache = new Map<string, { display: TemplateDisplay | null; at: number }>()

export function clearTemplateDisplayCache() {
  cache.clear()
}

/** Templates belong to the provider's connections, whoever asks: read as the provider. Null when unreadable or too slow (remembered for a short while, and logged). */
export async function readTemplateDisplay(connectionId: string, node: string, vmid: number): Promise<TemplateDisplay | null> {
  const key = `${connectionId}:${node}:${vmid}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < (hit.display ? TEMPLATE_DISPLAY_TTL_MS : TEMPLATE_DISPLAY_FAILURE_TTL_MS)) return hit.display
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const read = runWithBackgroundTenant(DEFAULT_TENANT_ID, async () => {
      const conn = await getConnectionById(connectionId)
      const cfg = await pveFetch<{ vga?: unknown; audio0?: unknown }>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`)
      return {
        vga: typeof cfg?.vga === "string" ? cfg.vga : null,
        audio0: typeof cfg?.audio0 === "string" ? cfg.audio0 : null,
      }
    })
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), TEMPLATE_DISPLAY_TIMEOUT_MS) })
    const display = await Promise.race([read, timeout])
    cache.set(key, { display, at: Date.now() })
    return display
  } catch (e) {
    console.warn(`[vdi] template display unreadable ${key.replace(/:/g, "/")}: ${e instanceof Error ? e.message : String(e)}`)
    cache.set(key, { display: null, at: Date.now() })
    return null
  } finally {
    clearTimeout(timer)
  }
}
