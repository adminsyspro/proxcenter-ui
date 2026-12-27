// Who may get a desktop of a pool (roadmap#285): a VdiUser of the tenant, or an
// IdP group of one realm (LDAP DN or OIDC group, matched against the groups the
// portal sent at the sign-in of a user of that realm).
import { randomUUID } from "node:crypto"

import { NextResponse } from "next/server"
import { z } from "zod"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { tenantVdiUser } from "@/lib/vdi/api"
import { isApps } from "@/lib/vdi/appsPool"
import { loadManagedPool, requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ poolId: string }> }

const bodySchema = z.object({
  vdiUserId: z.string().min(1).max(64).optional(),
  realmId: z.string().min(1).max(64).optional(),
  groupRef: z.string().trim().min(1).max(512).optional(),
}).strict().refine(v => (v.vdiUserId ? !v.realmId && !v.groupRef : !!v.realmId && !!v.groupRef), "either vdiUserId, or realmId with groupRef")

export async function GET(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { pool, denied } = await loadManagedPool(access.user as VdiUser, (await ctx.params).poolId)
  if (denied) return denied
  const rows = await prisma.vdiEntitlement.findMany({
    where: { poolId: pool!.id },
    include: { vdiUser: { select: { email: true, displayName: true, realm: { select: { name: true, kind: true } } } }, realm: { select: { name: true, kind: true } } },
    orderBy: { createdAt: "asc" },
  })
  return NextResponse.json({
    data: rows.map(e => ({ id: e.id, vdiUserId: e.vdiUserId, vdiUserEmail: e.vdiUser?.email ?? null, vdiUserName: e.vdiUser?.displayName ?? null, realmId: e.realmId, realmName: (e.realm ?? e.vdiUser?.realm)?.name ?? null, realmKind: (e.realm ?? e.vdiUser?.realm)?.kind ?? null, groupRef: e.groupRef, createdAt: e.createdAt })),
  })
}

async function handlePost(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser
  const { pool, denied } = await loadManagedPool(user, (await ctx.params).poolId)
  if (denied) return denied
  // Rights on applications are given application by application.
  if (isApps(pool!)) return vdiCode("apps_pool_entitlements", 409)

  const parsed = bodySchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const { vdiUserId, realmId, groupRef } = parsed.data
  const target = vdiUserId ? await tenantVdiUser(vdiUserId, user.tenantId) : null
  if (vdiUserId && !target) return vdiCode("user_not_found", 404)
  // A realm of another tenant answers like one that does not exist.
  if (realmId && !(await prisma.vdiRealm.findFirst({ where: { id: realmId, tenantId: user.tenantId }, select: { id: true } }))) return vdiCode("realm_not_found", 404)

  let row
  try {
    row = await prisma.vdiEntitlement.create({ data: { id: randomUUID(), poolId: pool!.id, vdiUserId: vdiUserId ?? null, realmId: realmId ?? null, groupRef: groupRef ?? null } })
  } catch (e: any) {
    if (e?.code === "P2002") return vdiCode("already_entitled", 409)
    throw e
  }
  await audit({
    action: "vdi.entitlement.create", category: "vdi", resourceType: "vdi_pool", resourceId: pool!.id, resourceName: pool!.name,
    details: { entitlementId: row.id, vdiUserId: row.vdiUserId, userEmail: target?.email ?? null, realmId: row.realmId, groupRef: row.groupRef },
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
    details: { entitlementId: row.id, vdiUserId: row.vdiUserId, realmId: row.realmId, groupRef: row.groupRef },
  })
  return NextResponse.json({ data: { id: row.id } })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_pool", resourceParam: "poolId", action: "vdi.entitlement.create" }, handlePost)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_pool", resourceParam: "poolId", action: "vdi.entitlement.delete" }, handleDelete)
