/**
 * Reads, every hour, what the licences count: the nodes have no event to count
 * them at, and the days when nobody opens nor ends a session are written too.
 * Every ProxCenter of a cluster does it: only a higher level is ever written,
 * so they need no leader. Timer discipline as in lib/vdc/usageHistory/sampler.ts.
 */
import { _impl as licenseImpl } from "@/lib/auth/requireEnterprise"
import { prisma } from "@/lib/db/prisma"
import { k8sNodeUsage } from "@/lib/k8s/license/nodeUsage"
import { effectiveHasFeature, Features } from "@/lib/license/features"
import type { PerLicenseUsage } from "@/lib/license/view"

import { vdiTerm } from "./read"
import { proxmoxScope } from "./scope"
import { purgeUsage, recordLicensed, recordPeopleNow, recordUsage } from "./store"

export const LICENSE_USAGE_TICK_MS = 3_600_000
export const LICENSE_USAGE_INITIAL_DELAY_MS = 45_000

/**
 * Write the nodes of each licence, but not of one whose count lacks a cluster:
 * the orchestrator keeps the last count of a cluster that does not answer, not
 * beyond its own restart. The first licence takes every cluster that has none
 * of its own.
 */
async function recordNodes(licenses: PerLicenseUsage[]): Promise<void> {
  const missing = await prisma.connection.findMany({
    where: { type: "pve", licenseExcluded: false, id: { notIn: licenses.flatMap(l => l.connections ?? []) } },
    select: { licenseMapping: { select: { license: { select: { licenseId: true } } } } },
  })
  const incomplete = new Set(missing.map(c => licenses.find(l => l.license_id === c.licenseMapping?.license.licenseId) ?? licenses[0]))
  for (const l of licenses) if (!incomplete.has(l)) await recordUsage("proxmox", proxmoxScope(l), l.used_nodes)
}

/** What cannot be read is left out: that day stays without a measure rather than with a false one. */
export async function sampleLicenseUsage(): Promise<void> {
  const license = await licenseImpl.getServerLicense()
  const steps: [string, () => Promise<unknown>][] = []
  if (license.nodeLicenses?.length) steps.push(["Proxmox nodes", () => recordNodes(license.nodeLicenses!)])
  if (effectiveHasFeature(license, Features.KUBERNETES)) steps.push(["Kubernetes nodes", async () => recordUsage("kubernetes", "", await k8sNodeUsage())])
  const term = vdiTerm(license)
  if (term) steps.push(["VDI users", recordPeopleNow])
  if (term && term.quantity > 0) steps.push(["VDI quantity", () => recordLicensed("vdi", "", term.quantity)])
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
