// Prepares a new version of a template from its source VM (roadmap#285), as
// /api/v1/vdi/template-builds makes the first one: the reconciler does the rest.
// The pools stay on the version they have (/api/v1/vdi/pools/[poolId]/update).
import { NextResponse } from "next/server"

import { withAudit } from "@/lib/audit/withAudit"
import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { buildView } from "@/lib/vdi/templateBuildStart"
import { auditStart } from "@/lib/vdi/templateStartAudit"
import { startVersion, versionCreateSchema } from "@/lib/vdi/templateVersion"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ templateId: string }> }

async function handlePost(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const parsed = versionCreateSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })

  const started = await startVersion(access.user as VdiUser, (await ctx.params).templateId, parsed.data)
  if (started.ok === false) return NextResponse.json({ error: started.code, ...(started.violations && { violations: started.violations }) }, { status: started.status })
  await auditStart(started.build)
  return NextResponse.json({ data: buildView(started.build) }, { status: 201 })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_template", resourceParam: "templateId", action: "vdi.template.build" }, handlePost)
