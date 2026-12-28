// Who may open an application (roadmap#285): as for a pool of desktops
// (lib/vdi/entitlementRoutes.ts). Windows is told nothing here.
import { randomUUID } from "node:crypto"

import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { auditedApp, loadApp } from "@/lib/vdi/appCatalogue"
import { askedRight, ENTITLED, entitlementView, rightDetails, unlessEntitled } from "@/lib/vdi/entitlementRoutes"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ poolId: string; appId: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const managed = await loadApp(access.user as VdiUser, ctx.params)
  if ("denied" in managed) return managed.denied
  const rows = await prisma.vdiAppEntitlement.findMany({ where: { appId: managed.app.id }, include: ENTITLED, orderBy: { createdAt: "asc" } })
  return NextResponse.json({ data: rows.map(entitlementView) })
}

async function handlePost(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const managed = await loadApp(access.user as VdiUser, ctx.params)
  if ("denied" in managed) return managed.denied
  const { pool, app } = managed
  const asked = await askedRight(req, (access.user as VdiUser).tenantId)
  if ("denied" in asked) return asked.denied
  const row = await unlessEntitled(prisma.vdiAppEntitlement.create({ data: { id: randomUUID(), appId: app.id, ...asked.right } }))
  if (!row) return vdiCode("already_entitled", 409)
  const about = auditedApp(pool, app)
  await audit({ action: "vdi.app.entitle", ...about, details: { ...about.details, ...rightDetails(row), userEmail: asked.userEmail } })
  return NextResponse.json({ data: row }, { status: 201 })
}

async function handleDelete(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const managed = await loadApp(access.user as VdiUser, ctx.params)
  if ("denied" in managed) return managed.denied
  const { pool, app } = managed
  const id = new URL(req.url).searchParams.get("id") ?? ""
  const row = await prisma.vdiAppEntitlement.findFirst({ where: { id, appId: app.id } })
  if (!row) return vdiCode("not_found", 404)
  await prisma.vdiAppEntitlement.delete({ where: { id: row.id } })
  const about = auditedApp(pool, app)
  await audit({ action: "vdi.app.unentitle", ...about, details: { ...about.details, ...rightDetails(row) } })
  return NextResponse.json({ data: { id: row.id } })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_app", resourceParam: "appId", action: "vdi.app.entitle" }, handlePost)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_app", resourceParam: "appId", action: "vdi.app.unentitle" }, handleDelete)
