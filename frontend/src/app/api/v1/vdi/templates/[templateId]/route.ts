// One template that ProxCenter prepared (roadmap#285): change its name, its note
// and the size of its last version (lib/vdi/templateEdit.ts), or delete it with all
// its versions (lib/vdi/templateDelete.ts), not while anything uses one of them.
import { NextResponse } from "next/server"

import { withAudit } from "@/lib/audit/withAudit"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { deleteVersions } from "@/lib/vdi/templateDelete"
import { editTemplate, templatePatchSchema } from "@/lib/vdi/templateEdit"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ templateId: string }> }

async function handlePatch(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const parsed = templatePatchSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })

  const edited = await editTemplate(access.user as VdiUser, (await ctx.params).templateId, parsed.data)
  if (edited.ok === false) return NextResponse.json({ error: edited.code, ...(edited.violations && { violations: edited.violations }) }, { status: edited.status })
  const { id, name, note } = edited.template
  return NextResponse.json({ data: { id, name, note } })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { templateId } = await ctx.params
  const deleted = await deleteVersions({ templateId, tenantId: (access.user as VdiUser).tenantId })
  if (deleted.ok === false) return vdiCode(deleted.code, deleted.status)
  return NextResponse.json({ data: { id: templateId, deleting: true } }, { status: 202 })
}

export const PATCH = withAudit({ category: "vdi", resourceType: "vdi_template", resourceParam: "templateId", action: "vdi.template.edit" }, handlePatch)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_template", resourceParam: "templateId", action: "vdi.template.build_delete" }, handleDelete)
