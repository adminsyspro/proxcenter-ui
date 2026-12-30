// Start the highest level of a licence again from what it counts now. The
// levels by day are kept. Provider only, same query as the reading.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { requireLicenceUsage } from "@/lib/license/usage/access"
import { countNow } from "@/lib/license/usage/read"
import { resetHighest } from "@/lib/license/usage/store"

export const runtime = "nodejs"

async function handlePost(req: Request, ctx: { params: Promise<{ kind: string }> }) {
  const access = await requireLicenceUsage(req, (await ctx.params).kind)
  if (access.denied) return access.denied
  const { kind, scope } = access
  const counted = await countNow(kind, scope)
  if (!counted) return NextResponse.json({ error: "not_found" }, { status: 404 })
  const { before, now } = await resetHighest(kind, scope, counted.now)
  await audit({ action: "license.usage.reset", category: "system", resourceType: "license", resourceId: kind, details: { kind, scope, before, now } })
  return NextResponse.json({ data: { highest: now } })
}

export const POST = withAudit({ category: "system", resourceType: "license", resourceParam: "kind", action: "license.usage.reset" }, handlePost)
