// Networks the provider lets each tenant put its RDP desktops in (roadmap#285).
// Provider tenant only, and a right on all of it: a tenant, or an admin of a few
// VMs, gets a bare 403. A list narrowed later keeps
// the pools it leaves outside (the answer names them); their connections are
// refused (tenantAllowsAddress).
import { NextResponse } from "next/server"
import { z } from "zod"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { DEFAULT_TENANT_ID } from "@/lib/tenant"
import { managesWholeTenant, requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { networkContains, normalizeNetworks } from "@/lib/vdi/networks"

export const runtime = "nodejs"

const putSchema = z.object({
  tenantId: z.string().min(1).max(64),
  networks: z.array(z.string().trim().max(64)).max(16),
}).strict()

async function requireProvider() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser
  return user.tenantId === DEFAULT_TENANT_ID && (await managesWholeTenant(user)) ? null : vdiCode("forbidden", 403)
}

export async function GET() {
  const denied = await requireProvider()
  if (denied) return denied

  const tenants = await prisma.tenant.findMany({
    where: { id: { not: DEFAULT_TENANT_ID } },
    select: { id: true, name: true, vdiNetworks: { select: { networks: true, updatedAt: true } } },
    orderBy: { name: "asc" },
  })
  return NextResponse.json({
    data: tenants.map(t => ({ tenantId: t.id, name: t.name, networks: t.vdiNetworks?.networks ?? [], updatedAt: t.vdiNetworks?.updatedAt ?? null })),
  })
}

async function handlePut(req: Request) {
  const denied = await requireProvider()
  if (denied) return denied

  const parsed = putSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const { tenantId } = parsed.data
  const normalised = normalizeNetworks(parsed.data.networks)
  if (normalised.ok === false) return vdiCode(normalised.code, 400)
  const { networks } = normalised

  const tenant = tenantId === DEFAULT_TENANT_ID
    ? null
    : await prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true, vdiNetworks: { select: { networks: true } } } })
  if (!tenant) return vdiCode("not_found", 404)

  const row = await prisma.vdiTenantNetworks.upsert({ where: { tenantId }, update: { networks }, create: { tenantId, networks } })
  await audit({
    action: "vdi.tenant_networks.update", category: "vdi", resourceType: "vdi_tenant_networks", resourceId: tenantId, resourceName: tenant.name,
    details: { before: tenant.vdiNetworks?.networks ?? [], after: networks },
  })

  const pools = await prisma.vdiPool.findMany({
    where: { tenantId, deletingAt: null, protocols: { has: "rdp" } },
    select: { id: true, name: true, desktopNetworks: true },
    orderBy: { name: "asc" },
  })
  const outsidePools = pools
    .filter(p => !p.desktopNetworks.every(n => networks.some(a => networkContains(a, n))))
    .map(({ id, name }) => ({ id, name }))
  return NextResponse.json({
    data: { tenantId, name: tenant.name, networks, updatedAt: row.updatedAt, warnings: outsidePools.length ? ["pools_outside_networks"] : [], outsidePools },
  })
}

export const PUT = withAudit({ category: "vdi", resourceType: "vdi_tenant_networks", action: "vdi.tenant_networks.update", resourceBodyField: "tenantId" }, handlePut)
