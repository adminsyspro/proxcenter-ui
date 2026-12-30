/** What a licence counts now, its history, and what the count is made of. For the provider only: every tenant is in it. */
import { _impl as licenseImpl, type ServerLicense } from "@/lib/auth/requireEnterprise"
import { prisma } from "@/lib/db/prisma"
import { k8sNodesByCluster } from "@/lib/k8s/license/nodeUsage"
import { effectiveHasFeature, Features, k8sNodeQuota, optionQuantity } from "@/lib/license/features"

import { vdiLicence, type UsageKind, type UsageTerm, type VdiLicence } from "./levels"
import { connectedPeople, readUsage, type UsageHistory } from "./store"
import { proxmoxScope } from "./scope"

/** A cluster or a tenant, and how many it counts for. */
export type UsagePart = { id: string; name: string; count: number }

export type LicenceUsage = UsageHistory & {
  kind: UsageKind
  /** null: no limit, or a VDI key that carries no quantity (`vdi.licensed` null). */
  licensed: number | null
  parts: UsagePart[]
  vdi?: VdiLicence
}

/** The VDI option of the installation; null without one. An orchestrator that does not say when it ends grants it or not. */
export function vdiTerm(license: ServerLicense): UsageTerm | null {
  if (license.optionTerms) return license.optionTerms[Features.VDI] ?? null
  return effectiveHasFeature(license, Features.VDI) ? { quantity: optionQuantity(license, Features.VDI), until: null } : null
}

const namesOf = async (ids: string[]) =>
  new Map((await prisma.connection.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map(c => [c.id, c.name]))

const largestFirst = (parts: UsagePart[]) => parts.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))

async function peopleByTenant(): Promise<UsagePart[]> {
  const people = await prisma.vdiUser.groupBy({ by: ["tenantId"], where: { sessions: { some: { endedAt: null } } }, _count: { _all: true } })
  const tenants = await prisma.tenant.findMany({ where: { id: { in: people.map(p => p.tenantId) } }, select: { id: true, name: true } })
  const names = new Map(tenants.map(t => [t.id, t.name]))
  return people.map(p => ({ id: p.tenantId, name: names.get(p.tenantId) ?? p.tenantId, count: p._count._all }))
}

type Counted = { now: number; licensed: number | null; parts: UsagePart[]; term?: UsageTerm }

/** Null when the installation holds no such licence, or nothing says so now. */
export async function countNow(kind: UsageKind, scope: string): Promise<Counted | null> {
  const license = await licenseImpl.getServerLicense()
  if (kind === "proxmox") {
    const row = license.nodeLicenses?.find(l => proxmoxScope(l) === scope)
    if (!row) return null
    const names = await namesOf(row.connections ?? [])
    const parts = (row.connections ?? []).map(id => ({ id, name: names.get(id) ?? id, count: row.connection_nodes?.[id] ?? 0 }))
    return { now: row.used_nodes, licensed: row.unlimited || row.max_nodes <= 0 ? null : row.max_nodes, parts }
  }
  if (scope !== "") return null
  if (kind === "kubernetes") {
    if (!effectiveHasFeature(license, Features.KUBERNETES)) return null
    const parts = await k8sNodesByCluster()
    return { now: parts.reduce((sum, p) => sum + p.count, 0), licensed: k8sNodeQuota(license), parts }
  }
  const term = vdiTerm(license)
  if (!term) return null
  const [now, parts] = await Promise.all([connectedPeople(), peopleByTenant()])
  return { now, licensed: term.quantity > 0 ? term.quantity : null, parts, term }
}

export async function licenceUsage(kind: UsageKind, scope: string): Promise<LicenceUsage | null> {
  const counted = await countNow(kind, scope)
  if (!counted) return null
  const { now, licensed, parts, term } = counted
  const usage = await readUsage(kind, scope, now)
  return { kind, licensed, parts: largestFirst(parts), ...usage, ...(term && { vdi: vdiLicence(term, usage, new Date()) }) }
}

