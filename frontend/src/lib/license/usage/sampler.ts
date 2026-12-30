/**
 * Reads, every hour, what the licences count: the nodes have no event to count
 * them at, and the days when nobody opens nor ends a session are written too.
 * Every ProxCenter of a cluster does it: only a higher level is ever written,
 * so they need no leader. Timer discipline as in lib/vdc/usageHistory/sampler.ts.
 */
import { dequal } from "dequal"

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

/** The last count of each cluster, by connection: the orchestrator forgets it when it restarts. */
export const NODE_COUNTS_KEY = "license.node_counts"

/**
 * Write the nodes of each licence, a cluster that the orchestrator has not
 * reached since its start with the last count kept here. The first licence
 * takes every cluster that has none of its own.
 */
async function recordNodes(licenses: PerLicenseUsage[]): Promise<void> {
  const where = { key_tenantId: { key: NODE_COUNTS_KEY, tenantId: "default" } }
  const [clusters, row] = await Promise.all([
    prisma.connection.findMany({ where: { type: "pve", licenseExcluded: false }, select: { id: true, licenseMapping: { select: { license: { select: { licenseId: true } } } } } }),
    prisma.setting.findUnique({ where, select: { value: true } }),
  ])
  const kept = (row?.value ?? {}) as Record<string, number>
  const counted: Record<string, number> = Object.assign({}, ...licenses.map(l => l.connection_nodes ?? {}))
  const counts: Record<string, number> = {}
  const nodes = new Map(licenses.map(l => [l, l.used_nodes]))
  for (const { id, licenseMapping } of clusters) {
    if (id in counted) counts[id] = counted[id]
    else if (typeof kept[id] === "number") {
      counts[id] = kept[id]
      const license = licenses.find(l => l.license_id === licenseMapping?.license.licenseId) ?? licenses[0]
      nodes.set(license, nodes.get(license)! + kept[id])
    }
  }
  for (const [l, count] of nodes) await recordUsage("proxmox", proxmoxScope(l), count)
  if (!dequal(counts, kept)) await prisma.setting.upsert({ where, create: { key: NODE_COUNTS_KEY, tenantId: "default", value: counts }, update: { value: counts, updatedAt: new Date() } })
}

/** The quantity of the day goes with a count: alone, it would say that nobody came. */
async function recordConnected(quantity: number): Promise<void> {
  await recordPeopleNow()
  if (quantity > 0) await recordLicensed("vdi", "", quantity)
}

/** What cannot be read is left out: that day stays without a measure rather than with a false one. */
export async function sampleLicenseUsage(): Promise<void> {
  const license = await licenseImpl.getServerLicense()
  const steps: [string, () => Promise<unknown>][] = []
  if (license.nodeLicenses?.length) steps.push(["Proxmox nodes", () => recordNodes(license.nodeLicenses!)])
  if (effectiveHasFeature(license, Features.KUBERNETES)) steps.push(["Kubernetes nodes", async () => recordUsage("kubernetes", "", await k8sNodeUsage())])
  const term = vdiTerm(license)
  if (term) steps.push(["VDI users", () => recordConnected(term.quantity)])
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
