/**
 * The templates of the VDI, as its administrators see them (roadmap#285): those
 * ProxCenter prepared or prepares, each with its versions, then those made by hand that
 * a pool uses. Each with its pools, and what their updates are at. Read from the inventory cache, never per VM, but for the
 * system of a template that ProxCenter knows nothing of.
 */

import { prisma } from "@/lib/db/prisma"

import { FREE } from "./assign"
import { isApps, storedInfo } from "./appsPool"
import { osWithin } from "./osWithin"
import { progress, REPLACED, updateView } from "./poolUpdateView"
import { readGuests } from "./reconcilerRuntime"
import { buildView } from "./templateBuildStart"

type Guests = NonNullable<Awaited<ReturnType<typeof readGuests>>>
type Guest = NonNullable<ReturnType<Guests["get"]>>
type Place = { connectionId: string; vdcId: string | null }

/** `unknown`: its cluster does not answer or is no longer this tenant's, or it is not a template yet. */
export type TemplatePresence = "there" | "gone" | "unknown"

const poolFields = {
  id: true, name: true, type: true, enabled: true, connectionId: true, vdcId: true, templateVmid: true, templateNode: true,
  minSize: true, maxSize: true, spareCount: true, protocols: true,
  desktops: { select: REPLACED }, updates: { orderBy: { createdAt: "desc" }, take: 1 },
} as const

export async function templateCatalogue(tenantId: string) {
  const [templates, pools] = await Promise.all([
    prisma.vdiTemplate.findMany({ where: { tenantId }, include: { builds: { orderBy: { version: "desc" } } }, orderBy: [{ createdAt: "desc" }, { id: "asc" }] }),
    prisma.vdiPool.findMany({ where: { tenantId, deletingAt: null }, select: poolFields, orderBy: { name: "asc" } }),
  ])
  const builds = templates.flatMap(t => t.builds).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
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
  const numberOf = (connectionId: string, vmid: number | null) => `${connectionId}:${vmid}`
  // The newest of a number: Proxmox gives again that of a template destroyed by hand.
  const newestOf = new Map<string, string>()
  for (const b of builds) if (b.vmid !== null && !newestOf.has(numberOf(b.connectionId, b.vmid))) newestOf.set(numberOf(b.connectionId, b.vmid), b.id)
  const isNewest = (b: (typeof builds)[number]) => newestOf.get(numberOf(b.connectionId, b.vmid)) === b.id
  /** Desktops cloned from the template under a number, in every pool of the tenant. */
  const clonedFrom = (connectionId: string, vmid: number, among = pools) => among.reduce((sum, p) => sum + (p.connectionId === connectionId ? p.desktops.filter(d => d.templateVmid === vmid).length : 0), 0)
  const poolsOf = (connectionId: string, vmid: number | null, version: number | null) => pools
    .filter(p => p.connectionId === connectionId && p.templateVmid === vmid)
    .map(p => {
      const servers = isApps(p) ? p.desktops.filter(d => d.state !== "deleting") : []
      return {
        id: p.id, name: p.name, type: p.type, enabled: p.enabled, total: p.desktops.length, maxSize: p.maxSize, version,
        /** Of another version than the pool, and to be replaced: an update stopped halfway left them. */
        older: version === null ? 0 : progress(p).left,
        /** The template each of the free ones comes from. */
        free: p.desktops.filter(d => d.state === "ready" && Object.keys(FREE).every(k => k === "state" || d[k as keyof typeof d] === null)).map(d => d.templateVmid),
        held: p.desktops.filter(d => d.assignedVdiUserId !== null).length,
        sessions: servers.reduce((sum, d) => sum + (storedInfo(d)?.sessions.length ?? 0), 0),
        update: updateView(p, p.updates[0]),
      }
    })
  const figures = (guest: Guest | null) => ({ cpu: guest?.maxcpu ?? null, memory: guest?.maxmem ?? null })
  const systemOnPve = async (place: Place, vmid: number, node: string) => {
    const { type } = await osWithin({ tenantId, connectionId: place.connectionId, templateVmid: vmid, templateNode: node })
    return type === "other" ? null : type
  }

  const prepared = templates.filter(t => t.builds.length > 0).map(({ builds: versions, ...template }) => {
    const seenAs = new Map(versions.map(b => [b.id, b.step !== "done" ? { presence: "unknown" as const, guest: null } : isNewest(b) ? asTemplate(b, b.vmid) : { presence: "gone" as const, guest: null }]))
    // What a pool made now would clone, else what is being prepared.
    const current = versions.find(b => b.step === "done") ?? versions[0]
    const { presence, guest } = seenAs.get(current.id)!
    const latest = versions[0]
    const source = seen(latest, latest.sourceVmid)
    return {
      key: template.id, templateId: template.id as string | null,
      build: buildView(latest), version: current.step === "done" ? current.version : null,
      connectionId: template.connectionId, vdcId: template.vdcId, location: location(template),
      vmid: current.vmid, node: guest?.node ?? current.node, name: template.name, note: template.note,
      system: versions.find(b => b.system)?.system ?? null, systemName: versions.find(b => b.systemName)?.systemName ?? null,
      ...figures(guest),
      presence,
      source: { vmid: latest.sourceVmid, name: source?.name ?? null, node: source?.node ?? latest.sourceNode, power: source?.status ?? "unknown" },
      versions: versions.map(b => ({ ...buildView(b), presence: seenAs.get(b.id)!.presence, desktops: b.vmid !== null && isNewest(b) ? clonedFrom(b.connectionId, b.vmid) : 0,
        /** Those of them that publish applications. */
        servers: b.vmid !== null && isNewest(b) ? clonedFrom(b.connectionId, b.vmid, pools.filter(isApps)) : 0 })),
      pools: versions.flatMap(b => (b.step === "done" && isNewest(b) ? poolsOf(b.connectionId, b.vmid, b.version) : [])).sort((a, b) => a.name.localeCompare(b.name)),
    }
  })
  const taken = new Set(newestOf.keys())
  const byHand = pools.filter(p => {
    const number = numberOf(p.connectionId, p.templateVmid)
    if (taken.has(number)) return false
    taken.add(number)
    return true
  }).map(p => {
    const { presence, guest } = asTemplate(p, p.templateVmid)
    return {
      key: numberOf(p.connectionId, p.templateVmid), templateId: null,
      build: null, version: null,
      connectionId: p.connectionId, vdcId: p.vdcId, location: location(p),
      vmid: p.templateVmid, node: guest?.node ?? p.templateNode, name: guest?.name ?? `#${p.templateVmid}`, note: null, system: null as string | null, systemName: null,
      ...figures(guest),
      presence,
      source: null,
      versions: [],
      pools: poolsOf(p.connectionId, p.templateVmid, null),
    }
  }).sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))

  const rows = [...prepared, ...byHand]
  await Promise.all(rows.map(async r => {
    if (r.system === null && r.presence === "there" && r.vmid !== null) r.system = await systemOnPve(r, r.vmid, r.node)
  }))
  return rows
}
