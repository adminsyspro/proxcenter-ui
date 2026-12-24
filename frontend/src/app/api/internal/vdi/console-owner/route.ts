// Server-to-server endpoint (roadmap#285): the broker listener asks, before it
// opens a console WebSocket for a portal user, whether the VDI session behind
// the console id belongs to that VdiUser and was opened through that portal,
// which must still serve the user's realm. The console id is only looked at,
// never consumed: ws-proxy trades it right after. Gated by APP_SECRET.
import { NextResponse } from "next/server"
import { z } from "zod"

import { readMultiUse } from "@/lib/console/session"
import { prisma } from "@/lib/db/prisma"
import { requireInternalCaller } from "@/lib/internal-auth"

export const runtime = "nodejs"

const bodySchema = z.object({
  kind: z.enum(["console", "spice"]),
  sessionId: z.string().min(1).max(128),
  realm: z.string().min(1).max(128),
  sub: z.string().min(1).max(256),
  portalId: z.string().min(1).max(128),
})

export async function POST(req: Request) {
  const denied = requireInternalCaller(req)
  if (denied) return denied

  const parsed = bodySchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 })

  const { sessionId, realm, sub, portalId } = parsed.data

  // Console (single use) and SPICE (multi use) ids live in one store; a read
  // does not consume either.
  const vdiSessionId = readMultiUse(sessionId)?.vdiSessionId
  if (typeof vdiSessionId !== "string" || !vdiSessionId) return NextResponse.json({ owned: false })

  // A disabled user, a user of a disabled realm or of a realm detached from the
  // portal, or a disabled portal opens nothing, even with a console id minted
  // before the switch.
  const user = await prisma.vdiUser.findFirst({ where: { realmId: realm, subject: sub, disabled: false, realm: { enabled: true, portals: { some: { portalId, portal: { enabled: true } } } } }, select: { id: true } })
  if (!user) return NextResponse.json({ owned: false })

  const session = await prisma.vdiSession.findFirst({ where: { id: vdiSessionId, vdiUserId: user.id, portalId, endedAt: null }, select: { id: true } })

  return NextResponse.json({ owned: session !== null })
}
