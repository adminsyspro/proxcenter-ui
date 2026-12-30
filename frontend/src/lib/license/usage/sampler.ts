/**
 * Reads, every hour, what the licences count: the nodes have no event to count
 * them at, and the days when nobody opens nor ends a session are written too.
 * Every ProxCenter of a cluster does it: only a higher level is ever written,
 * so they need no leader. Timer discipline as in lib/vdc/usageHistory/sampler.ts.
 */
import { _impl as licenseImpl } from "@/lib/auth/requireEnterprise"
import { k8sNodeUsage } from "@/lib/k8s/license/nodeUsage"
import { effectiveHasFeature, Features } from "@/lib/license/features"

import { vdiTerm } from "./read"
import { proxmoxScope } from "./scope"
import { purgeUsage, recordPeopleNow, recordUsage } from "./store"

export const LICENSE_USAGE_TICK_MS = 3_600_000
export const LICENSE_USAGE_INITIAL_DELAY_MS = 45_000

/** What cannot be read is left out: that day stays without a measure rather than with a false one. */
export async function sampleLicenseUsage(): Promise<void> {
  const license = await licenseImpl.getServerLicense()
  const steps: [string, () => Promise<unknown>][] = (license.nodeLicenses ?? []).map(l => ["Proxmox nodes", () => recordUsage("proxmox", proxmoxScope(l), l.used_nodes)])
  if (effectiveHasFeature(license, Features.KUBERNETES)) steps.push(["Kubernetes nodes", async () => recordUsage("kubernetes", "", await k8sNodeUsage())])
  if (vdiTerm(license)) steps.push(["VDI users", recordPeopleNow])
  steps.push(["purge", () => purgeUsage()])
  for (const [what, run] of steps) {
    try {
      await run()
    } catch (e) {
      console.warn("[license-usage] not kept:", what, e instanceof Error ? e.message : "unknown error")
    }
  }
}

export function startLicenseUsageSampler(options: { tickMs?: number; initialDelayMs?: number } = {}): () => void {
  let inFlight = false
  let interval: ReturnType<typeof setInterval> | undefined
  const tick = () => {
    if (inFlight) return
    inFlight = true
    void sampleLicenseUsage()
      .catch(e => console.error("[license-usage] pass failed:", e instanceof Error ? e.message : "unknown error"))
      .finally(() => { inFlight = false })
  }
  const first = setTimeout(() => {
    tick()
    interval = setInterval(tick, options.tickMs ?? LICENSE_USAGE_TICK_MS)
    interval.unref()
  }, options.initialDelayMs ?? LICENSE_USAGE_INITIAL_DELAY_MS)
  first.unref()
  return () => {
    clearTimeout(first)
    clearInterval(interval)
  }
}
