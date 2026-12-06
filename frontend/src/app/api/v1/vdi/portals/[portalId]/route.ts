// One paired VDI portal (roadmap#285): rename, change its source CIDRs, enable
// or disable, unpair. Provider tenant only. The key is fixed: to rotate it, pair
// the portal again. The listener drops a change within its 30 s config refresh.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { portalPatchSchema, portalView, providerOnly } from "@/lib/vdi/portalApi"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ portalId: string }> }

async function handlePatch(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const notProvider = providerOnly(access.user as VdiUser)
  if (notProvider) return notProvider

  const portal = await prisma.vdiPortal.findUnique({ where: { id: (await ctx.params).portalId } })
  if (!portal) return vdiCode("not_found", 404)

  const parsed = portalPatchSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const patch = parsed.data
  if (patch.name && patch.name !== portal.name && await prisma.vdiPortal.findUnique({ where: { name: patch.name }, select: { id: true } })) {
    return vdiCode("name_taken", 409)
  }

  let updated
  try {
    updated = await prisma.vdiPortal.update({ where: { id: portal.id }, data: patch })
  } catch (e: any) {
    if (e?.code === "P2002") return vdiCode("name_taken", 409)
    throw e
  }
  await audit({ action: "vdi.portal.update", category: "vdi", resourceType: "vdi_portal", resourceId: updated.id, resourceName: updated.name, details: { changes: patch } })
  return NextResponse.json({ data: portalView(updated) })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const notProvider = providerOnly(access.user as VdiUser)
  if (notProvider) return notProvider

  const portal = await prisma.vdiPortal.findUnique({ where: { id: (await ctx.params).portalId } })
  if (!portal) return vdiCode("not_found", 404)
  await prisma.vdiPortal.delete({ where: { id: portal.id } })
  await audit({ action: "vdi.portal.delete", category: "vdi", resourceType: "vdi_portal", resourceId: portal.id, resourceName: portal.name })
  return NextResponse.json({ data: { id: portal.id } })
}

export const PATCH = withAudit({ category: "vdi", resourceType: "vdi_portal", resourceParam: "portalId", action: "vdi.portal.update" }, handlePatch)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_portal", resourceParam: "portalId", action: "vdi.portal.delete" }, handleDelete)
