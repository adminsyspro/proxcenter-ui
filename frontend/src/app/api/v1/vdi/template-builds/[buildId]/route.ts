// One Windows template build (roadmap#285): delete it. A finished one is only
// forgotten, its template stays. Any other is handed to the reconciler, which
// stops the copy under way, destroys the VM once Proxmox says that it is the
// one of this build, then removes the row. Not one that became the template of a
// pool after all.
import type { VdiTemplateBuild } from "@prisma/client"
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"
import { requireVdiManage, rowsInScope, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { isPoolTemplate } from "@/lib/vdi/templateBuild"
import { templateBuildPve } from "@/lib/vdi/templateBuildPve"
import { buildVms } from "@/lib/vdi/templateBuildStart"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ buildId: string }> }

/** A conversion that ended after its build had failed. Without an answer of Proxmox, the reconciler finds out before it destroys anything. */
async function isTemplateInUse(build: VdiTemplateBuild): Promise<boolean> {
  if (build.vmid === null || (await prisma.vdiPool.count({ where: { connectionId: build.connectionId, templateVmid: build.vmid } })) === 0) return false
  const copy = await templateBuildPve.copyOnPve({ connectionId: build.connectionId, tenantId: DEFAULT_TENANT_ID }, build.vmid).catch(() => null)
  return copy !== null && isPoolTemplate(build, copy.config)
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser
  const mine = { id: (await ctx.params).buildId, tenantId: user.tenantId }

  // Again when the reconciler moved it to another step between the read and the write.
  for (;;) {
    const build = await prisma.vdiTemplateBuild.findFirst({ where: mine })
    if (!build || (await rowsInScope(user, [build], buildVms)).length === 0) return vdiCode("not_found", 404)
    const deleting = build.step !== "done"
    if (build.step === "error" && (await isTemplateInUse(build))) return vdiCode("template_in_use", 409)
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

export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_template_build", resourceParam: "buildId", action: "vdi.template.build_delete" }, handleDelete)
