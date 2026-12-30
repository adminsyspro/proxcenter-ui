/**
 * The templates of the VDI, as its administrators see them (roadmap#285): those
 * ProxCenter prepared or prepares, then those made by hand that a pool uses.
 * Each with its pools. Read from the inventory cache, never per VM, but for the
 * system of a template that ProxCenter knows nothing of.
 */
import type { VdiTemplateBuild } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { readGuests } from "./reconcilerRuntime"
import { buildView } from "./templateBuildStart"
import { osWithin } from "./templateOs"

type Guests = NonNullable<Awaited<ReturnType<typeof readGuests>>>
type Guest = NonNullable<ReturnType<Guests["get"]>>
type Place = { connectionId: string; vdcId: string | null }

/** `unknown`: its cluster does not answer or is no longer this tenant's, or it is not a template yet. */
export type TemplatePresence = "there" | "gone" | "unknown"

const poolFields = { id: true, name: true, type: true, enabled: true, connectionId: true, vdcId: true, templateVmid: true, templateNode: true, _count: { select: { desktops: true } } } as const

export async function templateCatalogue(tenantId: string) {
  const [builds, pools] = await Promise.all([
    prisma.vdiTemplateBuild.findMany({ where: { tenantId }, orderBy: [{ createdAt: "desc" }, { id: "asc" }] }),
    prisma.vdiPool.findMany({ where: { tenantId, deletingAt: null }, select: poolFields, orderBy: { name: "asc" } }),
  ])
  const connectionIds = [...new Set([...builds, ...pools].map(x => x.connectionId))]
  const vdcIds = [...new Set([...builds, ...pools].flatMap(x => x.vdcId ?? []))]
  const [inventories, connections, vdcs] = await Promise.all([
    Promise.all(connectionIds.map(async id => [id, await readGuests(id).catch(() => null)] as const)).then(list => new Map(list)),
    prisma.connection.findMany({ where: { id: { in: connectionIds }, tenantId }, select: { id: true, name: true } }).then(list => new Map(list.map(c => [c.id, c.name]))),
    prisma.vdc.findMany({ where: { id: { in: vdcIds }, tenantId }, select: { id: true, name: true, pvePoolName: true } }).then(list => new Map(list.map(v => [v.id, v]))),
  ])

  /** A cluster given to another tenant leaves the rows of the former one behind: they show nothing of it any more. */
  const reachable = ({ connectionId, vdcId }: Place) => (vdcId === null ? connections.has(connectionId) : vdcs.has(vdcId))
  /** In a vDC only while the VM is in the PVE pool of that vDC: the number may be somebody else's since. */
  const seen = (place: Place, vmid: number | null): Guest | null => {
    const { connectionId, vdcId } = place
    const guest = vmid === null || !reachable(place) ? undefined : inventories.get(connectionId)?.get(vmid)
    if (!guest) return null
    return vdcId === null || (!!guest.pool && guest.pool === vdcs.get(vdcId)?.pvePoolName) ? guest : null
  }
  const location = ({ connectionId, vdcId }: Place) => (vdcId === null ? connections.get(connectionId) : vdcs.get(vdcId)?.name) ?? "-"
  const asTemplate = (place: Place, vmid: number | null): { presence: TemplatePresence; guest: Guest | null } => {
    if (!reachable(place) || !inventories.get(place.connectionId)) return { presence: "unknown", guest: null }
    const guest = seen(place, vmid)
    return guest?.template && (!guest.type || guest.type === "qemu") ? { presence: "there", guest } : { presence: "gone", guest: null }
  }
  const poolsOf = (connectionId: string, vmid: number | null) => pools
    .filter(p => p.connectionId === connectionId && p.templateVmid === vmid)
    .map(p => ({ id: p.id, name: p.name, type: p.type, enabled: p.enabled, total: p._count.desktops }))
  const figures = (guest: Guest | null) => ({ cpu: guest?.maxcpu ?? null, memory: guest?.maxmem ?? null })
  const systemOnPve = async (place: Place, vmid: number, node: string) => {
    const { type } = await osWithin({ tenantId, connectionId: place.connectionId, templateVmid: vmid, templateNode: node })
    return type === "other" ? null : type
  }

  // The newest of a number: Proxmox gives again that of a template destroyed by hand.
  const taken = new Set<string>()
  const numberOf = (connectionId: string, vmid: number | null) => `${connectionId}:${vmid}`

  const prepared = builds.map((b: VdiTemplateBuild) => {
    const number = numberOf(b.connectionId, b.vmid)
    const newest = b.vmid !== null && !taken.has(number)
    if (newest) taken.add(number)
    const now = b.step !== "done" ? { presence: "unknown" as const, guest: null } : newest ? asTemplate(b, b.vmid) : { presence: "gone" as const, guest: null }
    const source = seen(b, b.sourceVmid)
    return {
      key: b.id,
      build: buildView(b),
      connectionId: b.connectionId, vdcId: b.vdcId, location: location(b),
      vmid: b.vmid, node: now.guest?.node ?? b.node, name: now.guest?.name ?? b.name, note: b.note, system: b.system,
      ...figures(now.guest),
      presence: now.presence,
      source: { vmid: b.sourceVmid, name: source?.name ?? null, node: source?.node ?? b.sourceNode, power: source?.status ?? "unknown" },
      pools: newest ? poolsOf(b.connectionId, b.vmid) : [],
    }
  })
  const byHand = pools.filter(p => {
    const number = numberOf(p.connectionId, p.templateVmid)
    if (taken.has(number)) return false
    taken.add(number)
    return true
  }).map(p => {
    const { presence, guest } = asTemplate(p, p.templateVmid)
    return {
      key: numberOf(p.connectionId, p.templateVmid),
      build: null,
      connectionId: p.connectionId, vdcId: p.vdcId, location: location(p),
      vmid: p.templateVmid, node: guest?.node ?? p.templateNode, name: guest?.name ?? `#${p.templateVmid}`, note: null, system: null as string | null,
      ...figures(guest),
      presence,
      source: null,
      pools: poolsOf(p.connectionId, p.templateVmid),
    }
  }).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))

  const rows = [...prepared, ...byHand]
  await Promise.all(rows.map(async r => {
    if (r.system === null && r.presence === "there" && r.vmid !== null) r.system = await systemOnPve(r, r.vmid, r.node)
  }))
  return rows
}
