// One template build (roadmap#285): change its template once it is finished
// (lib/vdi/templateEdit.ts), or delete it. A finished one is only forgotten, its
// template stays; not while a pool uses it. Any other is handed to the reconciler, which stops the copy
// under way, destroys the VM once Proxmox says that it is the one of this build,
// then removes the row. Not one that became the template of a pool after all.
import type { VdiTemplateBuild } from "@prisma/client"
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { isPoolTemplate } from "@/lib/vdi/templateBuild"
import { templateBuildPve } from "@/lib/vdi/templateBuildPve"
import { buildView } from "@/lib/vdi/templateBuildStart"
import { buildPatchSchema, editTemplate } from "@/lib/vdi/templateEdit"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ buildId: string }> }

/** A conversion that ended after its build had failed. Without an answer of Proxmox, the reconciler finds out before it destroys anything. */
async function isTemplateInUse(build: VdiTemplateBuild): Promise<boolean> {
  if (build.vmid === null || (await prisma.vdiPool.count({ where: { connectionId: build.connectionId, templateVmid: build.vmid } })) === 0) return false
  const copy = await templateBuildPve.copyOnPve({ connectionId: build.connectionId, tenantId: DEFAULT_TENANT_ID }, build.vmid).catch(() => null)
  return copy !== null && isPoolTemplate(build, copy.config)
}

/** A finished template that pools clone: without its row, the list would show it again as one made by hand, its note and its source lost. */
async function hasPools({ tenantId, connectionId, vmid, createdAt }: VdiTemplateBuild): Promise<boolean> {
  if (vmid === null) return false
  // Its number, and the pools with it, may be those of a newer one.
  if (await prisma.vdiTemplateBuild.count({ where: { tenantId, connectionId, vmid, createdAt: { gt: createdAt } } })) return false
  return (await prisma.vdiPool.count({ where: { tenantId, connectionId, templateVmid: vmid, deletingAt: null } })) > 0
}

async function handlePatch(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const parsed = buildPatchSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })

  const edited = await editTemplate(access.user as VdiUser, (await ctx.params).buildId, parsed.data)
  if (edited.ok === false) return NextResponse.json({ error: edited.code, ...(edited.violations && { violations: edited.violations }) }, { status: edited.status })
  return NextResponse.json({ data: buildView(edited.build) })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser
  const mine = { id: (await ctx.params).buildId, tenantId: user.tenantId }

  // Again when the reconciler moved it to another step between the read and the write.
  for (;;) {
    const build = await prisma.vdiTemplateBuild.findFirst({ where: mine })
    if (!build) return vdiCode("not_found", 404)
    const deleting = build.step !== "done"
    if (build.step === "error" ? await isTemplateInUse(build) : !deleting && (await hasPools(build))) return vdiCode("template_in_use", 409)
    if (build.step !== "deleting") {
      const asRead = { ...mine, step: build.step }
      const { count } = deleting
        ? await prisma.vdiTemplateBuild.updateMany({ where: asRead, data: { step: "deleting", error: null, errorDetail: null } })
        : await prisma.vdiTemplateBuild.deleteMany({ where: asRead })
      if (count !== 1) continue
      await audit({
        action: "vdi.template.build_delete", category: "vdi", resourceType: "vdi_template_build", resourceId: build.id, resourceName: build.name,
        details: { step: build.step, vmid: build.vmid },
      })
    }
    return NextResponse.json({ data: { id: build.id, deleting } }, { status: deleting ? 202 : 200 })
  }
}

export const PATCH = withAudit({ category: "vdi", resourceType: "vdi_template_build", resourceParam: "buildId", action: "vdi.template.edit" }, handlePatch)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_template_build", resourceParam: "buildId", action: "vdi.template.build_delete" }, handleDelete)
