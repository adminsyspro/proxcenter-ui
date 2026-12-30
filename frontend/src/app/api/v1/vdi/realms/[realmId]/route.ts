// One realm (roadmap#285): rename, enable or disable, delete. Its kind is fixed.
// A disabled realm refuses its users at the next broker call (the console
// sessions already open are not closed). A realm whose users still hold a
// desktop cannot be deleted; deleting it removes its users with their
// entitlements and session history.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { realmPatchSchema, realmView, reach, withPortals } from "@/lib/vdi/portalApi"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ realmId: string }> }

async function handlePatch(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser
  const realm = await prisma.vdiRealm.findFirst({ where: { id: (await ctx.params).realmId, ...reach(user) } })
  if (!realm) return vdiCode("not_found", 404)

  const parsed = realmPatchSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const patch = parsed.data
  if (patch.name && patch.name !== realm.name && await prisma.vdiRealm.findUnique({ where: { tenantId_name: { tenantId: realm.tenantId, name: patch.name } }, select: { id: true } })) {
    return vdiCode("name_taken", 409)
  }

  let updated
  try {
    updated = await prisma.vdiRealm.update({ where: { id: realm.id }, data: patch, include: withPortals })
  } catch (e: unknown) {
    if ((e as { code?: string } | null)?.code === "P2002") return vdiCode("name_taken", 409)
    throw e
  }
  await audit({ action: "vdi.realm.update", category: "vdi", resourceType: "vdi_realm", resourceId: updated.id, resourceName: updated.name, details: { tenantId: updated.tenantId, changes: patch } })
  return NextResponse.json({ data: realmView(user, updated) })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const realm = await prisma.vdiRealm.findFirst({ where: { id: (await ctx.params).realmId, ...reach(access.user as VdiUser) } })
  if (!realm) return vdiCode("not_found", 404)

  if (await prisma.vdiDesktop.count({ where: { assignedVdiUser: { realmId: realm.id } } }) > 0) return vdiCode("realm_in_use", 409)

  await prisma.vdiRealm.delete({ where: { id: realm.id } })
  await audit({ action: "vdi.realm.delete", category: "vdi", resourceType: "vdi_realm", resourceId: realm.id, resourceName: realm.name, details: { tenantId: realm.tenantId, kind: realm.kind } })
  return NextResponse.json({ data: { id: realm.id } })
}

export const PATCH = withAudit({ category: "vdi", resourceType: "vdi_realm", resourceParam: "realmId", action: "vdi.realm.update" }, handlePatch)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_realm", resourceParam: "realmId", action: "vdi.realm.delete" }, handleDelete)
