// Disable or re-enable a desktop user (roadmap#285). Takes effect at the next
// broker call (the guard answers 403 user_disabled): a console already open is
// closed by its portal at its next heartbeat. The user's desktop stays assigned.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { reach, vdiUserPatchSchema } from "@/lib/vdi/portalApi"
import { journalName } from "@/lib/vdi/principal"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ vdiUserId: string }> }

async function handlePatch(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const target = await prisma.vdiUser.findFirst({ where: { id: (await ctx.params).vdiUserId, ...reach(access.user as VdiUser) }, include: { realm: { select: { name: true } } } })
  if (!target) return vdiCode("not_found", 404)

  const parsed = vdiUserPatchSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const { disabled } = parsed.data

  const updated = await prisma.vdiUser.update({ where: { id: target.id }, data: { disabled } })
  await audit({
    action: disabled ? "vdi.user.disable" : "vdi.user.enable", category: "vdi", resourceType: "vdi_user", resourceId: target.id, resourceName: journalName(target),
    details: { tenantId: target.tenantId, realmId: target.realmId, realmName: target.realm.name },
  })
  return NextResponse.json({ data: { id: updated.id, email: updated.email, displayName: updated.displayName, realmId: updated.realmId, tenantId: updated.tenantId, disabled: updated.disabled } })
}

export const PATCH = withAudit({ category: "vdi", resourceType: "vdi_user", resourceParam: "vdiUserId", action: "vdi.user.update" }, handlePatch)
