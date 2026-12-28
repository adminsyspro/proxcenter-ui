// Who may get a desktop of a pool (roadmap#285): a VdiUser of the tenant, or an
// IdP group of one realm (lib/vdi/entitlementRoutes.ts).
import { randomUUID } from "node:crypto"

import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { isApps } from "@/lib/vdi/appsPool"
import { askedRight, ENTITLED, entitlementView, rightDetails, unlessEntitled } from "@/lib/vdi/entitlementRoutes"
import { loadManagedPool, requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ poolId: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { pool, denied } = await loadManagedPool(access.user as VdiUser, (await ctx.params).poolId)
  if (denied) return denied
  const rows = await prisma.vdiEntitlement.findMany({ where: { poolId: pool!.id }, include: ENTITLED, orderBy: { createdAt: "asc" } })
  return NextResponse.json({ data: rows.map(entitlementView) })
}

async function handlePost(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser
  const { pool, denied } = await loadManagedPool(user, (await ctx.params).poolId)
  if (denied) return denied
  // Rights on applications are given application by application.
  if (isApps(pool!)) return vdiCode("apps_pool_entitlements", 409)

  const asked = await askedRight(req, user.tenantId)
  if ("denied" in asked) return asked.denied
  const row = await unlessEntitled(prisma.vdiEntitlement.create({ data: { id: randomUUID(), poolId: pool!.id, ...asked.right } }))
  if (!row) return vdiCode("already_entitled", 409)
  await audit({
    action: "vdi.entitlement.create", category: "vdi", resourceType: "vdi_pool", resourceId: pool!.id, resourceName: pool!.name,
    details: { ...rightDetails(row), userEmail: asked.userEmail },
  })
  return NextResponse.json({ data: row }, { status: 201 })
}

async function handleDelete(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { pool, denied } = await loadManagedPool(access.user as VdiUser, (await ctx.params).poolId)
  if (denied) return denied

  const id = new URL(req.url).searchParams.get("id") ?? ""
  const row = await prisma.vdiEntitlement.findFirst({ where: { id, poolId: pool!.id } })
  if (!row) return vdiCode("not_found", 404)
  await prisma.vdiEntitlement.delete({ where: { id: row.id } })
  await audit({
    action: "vdi.entitlement.delete", category: "vdi", resourceType: "vdi_pool", resourceId: pool!.id, resourceName: pool!.name,
    details: rightDetails(row),
  })
  return NextResponse.json({ data: { id: row.id } })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_pool", resourceParam: "poolId", action: "vdi.entitlement.create" }, handlePost)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_pool", resourceParam: "poolId", action: "vdi.entitlement.delete" }, handleDelete)
