// Overview of the caller's tenant VDI (roadmap#285): desktops by state,
// sessions, resources, alerts and latest sessions, for the admin dashboard.
import { NextResponse } from "next/server"

import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { readVdiLicence } from "@/lib/vdi/licence"
import { buildVdiOverview } from "@/lib/vdi/overview"
import { isProvider } from "@/lib/vdi/portalApi"
import { readGuests, readNodeCapacities } from "@/lib/vdi/reconcilerRuntime"

export const runtime = "nodejs"

export async function GET() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  return NextResponse.json({ data: await buildVdiOverview({ tenantId: user.tenantId, provider: isProvider(user) }, readGuests, readNodeCapacities, readVdiLicence) })
}
