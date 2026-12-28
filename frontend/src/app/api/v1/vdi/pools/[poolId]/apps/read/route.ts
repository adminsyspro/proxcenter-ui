// The programs in the Start menu of a ready server of the pool (roadmap#285), to pick
// applications from. A POST since it runs something in Windows, for up to 30 s; it changes nothing.
import { NextResponse } from "next/server"

import { loadAppsPool, refuseApp, startMenu } from "@/lib/vdi/appCatalogue"
import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"

export const runtime = "nodejs"

export async function POST(_req: Request, ctx: { params: Promise<{ poolId: string }> }) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const managed = await loadAppsPool(access.user as VdiUser, ctx.params)
  if ("denied" in managed) return managed.denied
  const programs = await startMenu(managed.pool)
  return typeof programs === "string" ? refuseApp(programs) : NextResponse.json({ data: programs })
}
