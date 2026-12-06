// POST /api/v1/vdi/sessions/{sessionId}/disconnect (roadmap#285): an admin ends
// an open session of its tenant, like the "Disconnect" of the portal user. The
// console stream closes with 4409; the desktop stays on and assigned. A session
// that is unknown, closed or of another tenant is a bare 404.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { logVdiFailure } from "@/lib/vdi/log"
import { endVdiSession } from "@/lib/vdi/sessions"
import { closeVdiStreams } from "@/lib/vdi/streams"

export const runtime = "nodejs"

async function handlePost(_req: Request, ctx: { params: Promise<{ sessionId: string }> }) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const session = await prisma.vdiSession.findFirst({
    where: { id: (await ctx.params).sessionId, endedAt: null, desktop: { pool: { tenantId: user.tenantId } } },
    include: { desktop: { select: { id: true, name: true, poolId: true, vmid: true } } },
  })
  if (!session) return vdiCode("not_found", 404)

  // False: closed by someone else since the lookup, nothing left to do.
  if (!(await endVdiSession(session.id, "disconnected"))) return vdiCode("not_found", 404)
  closeVdiStreams(session.id, "disconnected")
  // The session is closed: a journal that fails must not turn the answer into an error.
  await audit({
    action: "vdi.session.disconnect", category: "vdi", resourceType: "vdi_desktop", resourceId: session.desktop.id, resourceName: session.desktop.name,
    details: { sessionId: session.id, poolId: session.desktop.poolId, vmid: session.desktop.vmid, protocol: session.protocol, vdiUserId: session.vdiUserId, by: "admin" },
  }).catch(e => logVdiFailure(`audit vdi.session.disconnect of session ${session.id} not written`, e))
  return NextResponse.json({ data: { ok: true } })
}

export const POST = withAudit({ category: "vdi", action: "vdi.session.disconnect", resourceType: "vdi_desktop", resourceParam: "sessionId" }, handlePost)
