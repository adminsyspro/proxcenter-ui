// The VDI licence (roadmap#285): how many people it allows and how many are
// connected, for the provider; for a tenant, only whether it is exceeded.
import { NextResponse } from "next/server"

import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { licenceViewFor, readVdiLicence } from "@/lib/vdi/licence"
import { isProvider } from "@/lib/vdi/portalApi"

export const runtime = "nodejs"

export async function GET() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const licence = await readVdiLicence()
  return NextResponse.json({ data: licence && licenceViewFor(isProvider(access.user as VdiUser), licence) })
}
