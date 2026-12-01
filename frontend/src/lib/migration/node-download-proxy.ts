import { getConnectionById } from "@/lib/connections/getConnection"
import { safeLog } from "@/lib/log/sanitize"
import { pveFetch } from "@/lib/proxmox/client"

import { type NodeDownloadProxy, normalizeNodeDownloadProxy } from "./node-downloads"

/**
 * The HTTP proxy declared in the cluster's Datacenter options, the one Proxmox
 * itself uses for apt, for a node preparation script to download through
 * (ui#1486). Null when none is declared. A read that fails, or a value that
 * cannot be passed to the shell safely, also gives null: the script then
 * downloads directly, as it did before, and its error names both remedies.
 */
export async function readNodeDownloadProxy(connectionId: string): Promise<NodeDownloadProxy | null> {
  let raw: unknown
  try {
    const conn = await getConnectionById(connectionId)
    const options = await pveFetch<{ http_proxy?: string } | null>(conn, "/cluster/options")
    raw = options?.http_proxy
  } catch (e) {
    console.warn("[migration] Could not read the Datacenter HTTP proxy, downloads go direct:", safeLog(e instanceof Error ? e.message : String(e)).replace(/[\r\n]/g, ""))
    return null
  }
  const proxy = normalizeNodeDownloadProxy(raw)
  if (raw && !proxy) console.warn("[migration] The Datacenter HTTP proxy is not a usable http:// URL, downloads go direct")
  return proxy
}

/** Suffix of an error message: which way the downloads went. */
export function downloadRouteNote(proxy: NodeDownloadProxy | null): string {
  return proxy ? ` (downloads went through the Proxmox HTTP proxy ${proxy.display})` : ""
}
