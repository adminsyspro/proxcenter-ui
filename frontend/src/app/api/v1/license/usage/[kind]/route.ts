// What a licence counts (Proxmox nodes, Kubernetes nodes, connected VDI users):
// now, the highest level, the last year by day, and the split by cluster or
// tenant. ?scope= names one of several Proxmox licences. Provider only.
import { NextResponse } from "next/server"

import { requireLicenceUsage } from "@/lib/license/usage/access"
import { licenceUsage } from "@/lib/license/usage/read"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(req: Request, ctx: { params: Promise<{ kind: string }> }) {
  const access = await requireLicenceUsage(req, (await ctx.params).kind)
  if (access.denied) return access.denied
  const usage = await licenceUsage(access.kind, access.scope)
  return usage ? NextResponse.json({ data: usage }) : NextResponse.json({ error: "not_found" }, { status: 404 })
}
