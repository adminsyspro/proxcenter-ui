// DELETE /api/v1/vdi/pools/{poolId}/desktops/{desktopId}/sessions (roadmap#285):
// signs one person out of a server of applications, in maintenance or not.
//   { id, sid }  the session as the list of the server names it. Windows compares
//                both in one call: a number used again by somebody else closes nothing.
// 503 server_silent: no answer, the session may be closed all the same.
import { NextResponse } from "next/server"
import { z } from "zod"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { isApps } from "@/lib/vdi/appsPool"
import { loadManagedPool, requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { logVdiFailure } from "@/lib/vdi/log"
import { accountOf, forgetServerSession, signOutOfServer } from "@/lib/vdi/serverActions"
import { SID } from "@/lib/vdi/windowsGuest"

export const runtime = "nodejs"

const bodySchema = z.strictObject({ id: z.int32().positive(), sid: z.string().regex(SID) })

type Ctx = { params: Promise<{ poolId: string; desktopId: string }> }

async function handleDelete(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { poolId, desktopId } = await ctx.params
  const { pool, denied } = await loadManagedPool(access.user as VdiUser, poolId)
  if (denied) return denied

  const parsed = bodySchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return vdiCode("invalid_input", 400)
  const session = parsed.data
  const server = isApps(pool!) ? await prisma.vdiDesktop.findFirst({ where: { id: desktopId, poolId: pool!.id } }) : null
  if (!server) return vdiCode("not_found", 404)
  // Before that, the steps of its preparation have its agent for themselves.
  if (server.state !== "ready") return vdiCode("server_not_ready", 409)

  const outcome = await signOutOfServer(pool!, server, session)
  if (outcome === "gone") return vdiCode("session_gone", 409)
  if (outcome === "silent") return vdiCode("server_silent", 503)
  if (outcome === "failed") return vdiCode("session_close_failed", 502)

  // The person is signed out: nothing below may turn the answer into an error.
  await audit({
    action: "vdi.server.session_close", category: "vdi", resourceType: "vdi_desktop", resourceId: server.id, resourceName: server.name,
    details: { poolId: pool!.id, vmid: server.vmid, sessionId: session.id, sid: session.sid, account: accountOf(server, session) },
  }).catch(e => logVdiFailure(`audit vdi.server.session_close of server ${server.id} not written`, e))
  await forgetServerSession(server.id, session).catch(e => logVdiFailure(`closed session of server ${server.id} still shown`, e))
  return NextResponse.json({ data: { closed: true } })
}

export const DELETE = withAudit({ category: "vdi", action: "vdi.server.session_close", resourceType: "vdi_desktop", resourceParam: "desktopId" }, handleDelete)
