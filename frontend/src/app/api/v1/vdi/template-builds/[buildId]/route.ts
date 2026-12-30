// One version of a template, or its preparation (roadmap#285): delete it
// (lib/vdi/templateDelete.ts), not while anything uses it. A template is changed,
// or deleted whole, by /api/v1/vdi/templates/[templateId].
import { NextResponse } from "next/server"

import { withAudit } from "@/lib/audit/withAudit"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { deleteVersions } from "@/lib/vdi/templateDelete"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ buildId: string }> }

async function handleDelete(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { buildId } = await ctx.params
  const deleted = await deleteVersions({ id: buildId, tenantId: (access.user as VdiUser).tenantId })
  if (deleted.ok === false) return vdiCode(deleted.code, deleted.status)
  return NextResponse.json({ data: { id: buildId, deleting: true } }, { status: 202 })
}

export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_template_build", resourceParam: "buildId", action: "vdi.template.build_delete" }, handleDelete)
