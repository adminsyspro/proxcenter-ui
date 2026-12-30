// What the pool dialog and the entitlement picker offer (roadmap#285): the
// connections (or, for a vDC tenant, its vDCs), the templates the tenant may
// clone, whether each cluster answers, its desktop users (VdiUser, with their realm), its realms and the IdP
// groups its users brought through the portal, by realm. A vDC tenant
// only sees the templates of its vDC pools, and no provider connection name.
// Each vDC comes with its subnets and the networks to propose to a new pool of
// it, each template with its system, and a tenant with the networks the
// provider allows its RDP desktops. The domains a pool may
// join are those lent to the tenant, by id and name.
import { NextResponse } from "next/server"

import { prisma } from "@/lib/db/prisma"
import { DEFAULT_TENANT_ID } from "@/lib/tenant"
import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { networkContains, tenantNetworks, vdcNetworks } from "@/lib/vdi/networks"
import { domainChoices } from "@/lib/vdi/poolDomain"
import { readGuests } from "@/lib/vdi/reconcilerRuntime"
import { templateOs, type DesktopOs } from "@/lib/vdi/templateOs"

export const runtime = "nodejs"

type TemplateOption = { connectionId: string; vdcId: string | null; vmid: number; node: string; name: string; os: DesktopOs }

const UNKNOWN_OS: DesktopOs = { type: "other", name: null }

/** A hung PVE never holds the answer longer than this. */
const OS_TIMEOUT_MS = 4_000

/** templateOs, or unknown when it is too slow. */
async function osWithin(pool: Parameters<typeof templateOs>[0]): Promise<DesktopOs> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<DesktopOs>(resolve => { timer = setTimeout(() => resolve(UNKNOWN_OS), OS_TIMEOUT_MS) })
  try {
    return await Promise.race([templateOs(pool), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** What a new pool of a vDC is offered: the API wants each network both inside a subnet of the vDC and inside what the provider allows. */
function insideBoth(subnets: string[], allowed: string[]): string[] {
  const within = (inner: string[], outer: string[]) => inner.filter(n => outer.some(o => networkContains(o, n)))
  return [...new Set([...within(subnets, allowed), ...within(allowed, subnets)])]
}

export async function GET() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const tenant = user.tenantId === DEFAULT_TENANT_ID
    ? null
    : await prisma.tenant.findUnique({ where: { id: user.tenantId }, select: { operatingModel: true } })
  const iaas = tenant?.operatingModel === "iaas"

  const vdcs = iaas
    ? await prisma.vdc.findMany({ where: { tenantId: user.tenantId }, select: { id: true, name: true, connectionId: true, pvePoolName: true }, orderBy: { name: "asc" } })
    : []
  const connections = iaas
    ? []
    : await prisma.connection.findMany({ where: { tenantId: user.tenantId, type: "pve" }, select: { id: true, name: true }, orderBy: { name: "asc" } })

  const templates: TemplateOption[] = []
  const connectionIds = iaas ? [...new Set(vdcs.map(v => v.connectionId))] : connections.map(c => c.id)
  const online = new Set<string>()
  for (const connectionId of connectionIds) {
    const guests = await readGuests(connectionId).catch(() => null)
    if (guests) online.add(connectionId)
    for (const [vmid, g] of guests ?? []) {
      if (!g.template || (g.type && g.type !== "qemu")) continue
      if (iaas) {
        const vdc = vdcs.find(v => v.connectionId === connectionId && v.pvePoolName === g.pool)
        if (!vdc) continue
        templates.push({ connectionId, vdcId: vdc.id, vmid, node: g.node, name: g.name ?? `VM ${vmid}`, os: UNKNOWN_OS })
      } else {
        templates.push({ connectionId, vdcId: null, vmid, node: g.node, name: g.name ?? `VM ${vmid}`, os: UNKNOWN_OS })
      }
    }
  }
  templates.sort((a, b) => a.vmid - b.vmid)
  // The system of each template, for the pool dialog.
  await Promise.all(templates.map(async tpl => {
    tpl.os = await osWithin({ tenantId: user.tenantId, connectionId: tpl.connectionId, templateVmid: tpl.vmid, templateNode: tpl.node })
  }))
  const networks = await vdcNetworks(vdcs.map(v => v.id))
  const allowed = user.tenantId === DEFAULT_TENANT_ID ? [] : await tenantNetworks(user.tenantId)

  const rows = await prisma.vdiUser.findMany({
    where: { tenantId: user.tenantId, disabled: false, realm: { enabled: true } },
    select: { id: true, email: true, displayName: true, groups: true, realmId: true, realm: { select: { name: true, kind: true } } },
    // The name for those without an email.
    orderBy: [{ email: "asc" }, { displayName: "asc" }],
  })
  const byRealm = new Map<string, Set<string>>()
  for (const u of rows) {
    const set = byRealm.get(u.realmId) ?? new Set<string>()
    u.groups.forEach(g => set.add(g))
    byRealm.set(u.realmId, set)
  }
  const groupsByRealm = Object.fromEntries([...byRealm].map(([id, set]) => [id, [...set].sort((a, b) => a.localeCompare(b))]))
  const realms = await prisma.vdiRealm.findMany({ where: { tenantId: user.tenantId }, select: { id: true, name: true, kind: true }, orderBy: { name: "asc" } })

  return NextResponse.json({
    data: {
      connections: connections.map(c => ({ ...c, online: online.has(c.id) })),
      vdcs: vdcs.map(({ pvePoolName: _pool, ...v }) => {
        const subnets = networks.get(v.id) ?? []
        return { ...v, networks: subnets, proposedNetworks: insideBoth(subnets, allowed) }
      }),
      templates,
      vdiUsers: rows.map(u => ({ id: u.id, email: u.email, displayName: u.displayName, realmName: u.realm.name, realmKind: u.realm.kind })),
      realms,
      groupsByRealm,
      allowedNetworks: allowed,
      domains: await domainChoices(user.tenantId),
    },
  })
}
