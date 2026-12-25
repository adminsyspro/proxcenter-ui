// One Windows template build (roadmap#285): delete it. A finished one is only
// forgotten, its template stays. Any other is handed to the reconciler, which
// stops the copy under way, destroys the VM once Proxmox says that it is the
// one of this build, then removes the row.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ buildId: string }> }

async function handleDelete(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const mine = { id: (await ctx.params).buildId, tenantId: (access.user as VdiUser).tenantId }

  // Again when the reconciler moved it to another step between the read and the write.
  for (;;) {
    const build = await prisma.vdiTemplateBuild.findFirst({ where: mine })
    if (!build) return vdiCode("not_found", 404)
    const deleting = build.step !== "done"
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
