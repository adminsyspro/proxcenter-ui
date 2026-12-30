// The templates of the VDI of the caller's tenant (roadmap#285): those prepared
// by ProxCenter, their preparation under way or failed included, and those made
// by hand that a pool uses. Option of the licence (vdi), vdi.manage, session
// only (lib/vdi/guard). They are prepared, changed and deleted by
// /api/v1/vdi/template-builds.
import { NextResponse } from "next/server"

import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { templateCatalogue } from "@/lib/vdi/templateCatalogue"

export const runtime = "nodejs"

export async function GET() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  return NextResponse.json({ data: await templateCatalogue((access.user as VdiUser).tenantId) })
}
