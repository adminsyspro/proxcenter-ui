// One paired VDI portal (roadmap#285): rename, change its source CIDRs and its
// realms, enable or disable, unpair. Provider tenant only. The key is fixed: to
// rotate it, pair the portal again. The listener picks a change up within its
// 30 s config refresh; the realms are read at every call, and detaching one ends
// the sessions its users hold through this portal.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { logVdiFailure } from "@/lib/vdi/log"
import { portalPatchSchema, portalView, providerOnly, withRealms } from "@/lib/vdi/portalApi"
import { endUnservedSessions } from "@/lib/vdi/portalRealms"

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
  const { realmIds, ...patch } = parsed.data
  if (patch.name && patch.name !== portal.name && await prisma.vdiPortal.findUnique({ where: { name: patch.name }, select: { id: true } })) {
    return vdiCode("name_taken", 409)
  }

  if (realmIds && await prisma.vdiRealm.count({ where: { id: { in: realmIds } } }) !== realmIds.length) return vdiCode("realm_not_found", 400)

  let before, updated
  try {
    [before, updated] = await prisma.$transaction(async tx => {
      // Written first, updatedAt included so that there is always a write: it
      // locks the row, and two changes of the realms follow one another.
      const old = await tx.vdiPortal.update({ where: { id: portal.id }, data: { ...patch, updatedAt: new Date() }, include: withRealms })
      if (!realmIds) return [old, old]
      await tx.vdiPortalRealm.deleteMany({ where: { portalId: portal.id, realmId: { notIn: realmIds } } })
      await tx.vdiPortalRealm.createMany({ data: realmIds.map(realmId => ({ portalId: portal.id, realmId })), skipDuplicates: true })
      return [old, await tx.vdiPortal.findUniqueOrThrow({ where: { id: portal.id }, include: withRealms })]
    })
  } catch (e: unknown) {
    if ((e as { code?: string } | null)?.code === "P2002") return vdiCode("name_taken", 409)
    // A realm deleted since the check above.
    if ((e as { code?: string } | null)?.code === "P2003") return vdiCode("realm_not_found", 400)
    throw e
  }
  const missing = (from: typeof updated, other: typeof updated) => from.realms.map(l => l.realm).filter(r => !other.realms.some(l => l.realm.id === r.id))
  const realms = realmIds ? { realmsAdded: missing(updated, before), realmsRemoved: missing(before, updated) } : {}
  // Before the sessions: ending them may fail, and the next change would no
  // longer know what this one detached. They end even when the journal fails.
  await audit({ action: "vdi.portal.update", category: "vdi", resourceType: "vdi_portal", resourceId: updated.id, resourceName: updated.name, details: { changes: patch, ...realms } })
    .catch(e => logVdiFailure(`audit vdi.portal.update of portal ${updated.id} not written`, e))
  // The links are gone: nothing reopens what this ends.
  if (realmIds) await endUnservedSessions(portal.id)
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
