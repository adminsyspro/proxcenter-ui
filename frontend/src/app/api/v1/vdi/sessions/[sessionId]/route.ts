// One VDI session of the caller's tenant, for the admin side panel (roadmap#285).
import { NextResponse } from "next/server"

import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { loadSessionDetail } from "@/lib/vdi/sessionDetail"

export const runtime = "nodejs"

export async function GET(_req: Request, ctx: { params: Promise<{ sessionId: string }> }) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied

  const detail = await loadSessionDetail(access.user as VdiUser, (await ctx.params).sessionId)
  if (!detail) return vdiCode("not_found", 404)
  return NextResponse.json({ data: detail })
}
