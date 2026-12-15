// Server-to-server endpoint (roadmap#285): ws-proxy reports the VDI streams
// it holds (heartbeat) and the end of one (its last socket closed). Gated by
// APP_SECRET via requireInternalCaller, like the console consume routes.
//
// The heartbeat answer names the reported sessions already ended, with their
// end reason (`ended: [{ id, reason }]`): ws-proxy closes a stream it still
// holds at its next heartbeat (60 s at most), in 4409 when the session was
// replaced or disconnected (through another replica, HA), in 4410 when it was
// signed out of Windows (`logged_off`), in 1012 otherwise (e.g. lost while
// Next was unreachable: the portal reconnects). See closeCodeFor in ws-proxy.js.
import { NextResponse } from "next/server"
import { z } from "zod"

import { requireInternalCaller } from "@/lib/internal-auth"
import { endedVdiSessions, endVdiSession, heartbeatVdiSessions, VDI_SESSION_CLOSE_REASONS } from "@/lib/vdi/sessions"

export const runtime = "nodejs"

const id = z.string().min(1).max(64)
const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("heartbeat"), vdiSessionIds: z.array(id).max(10_000) }),
  z.object({ action: z.literal("end"), vdiSessionId: id, reason: z.enum(VDI_SESSION_CLOSE_REASONS).default("closed") }),
])

export async function POST(req: Request) {
  const denied = requireInternalCaller(req)
  if (denied) return denied

  const parsed = bodySchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 })

  if (parsed.data.action === "heartbeat") {
    const ids = parsed.data.vdiSessionIds
    return NextResponse.json({ alive: await heartbeatVdiSessions(ids), ended: await endedVdiSessions(ids) })
  }
  return NextResponse.json({ ended: await endVdiSession(parsed.data.vdiSessionId, parsed.data.reason) })
}
