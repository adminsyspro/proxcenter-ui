// Load of the tenant's VDI desktops over time (roadmap#285), from the Proxmox RRD.
import { NextResponse } from "next/server"

import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { isLoadTimeframe, vdiLoadHistory } from "@/lib/vdi/loadHistory"

export const runtime = "nodejs"

export async function GET(req: Request) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const timeframe = new URL(req.url).searchParams.get("timeframe")
  if (!isLoadTimeframe(timeframe)) return NextResponse.json({ error: "invalid_input" }, { status: 400 })

  return NextResponse.json({ data: await vdiLoadHistory({ tenantId: user.tenantId }, timeframe) })
}
