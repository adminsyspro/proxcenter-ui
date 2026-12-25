// Windows templates being built from a VM, for the caller's tenant
// (roadmap#285): list, and start one. Enterprise (vdi), vdi.manage, session
// only (lib/vdi/guard). The request asks Proxmox for the copy; the reconciler
// does the rest (lib/vdi/templateBuild.ts).
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { buildCreateSchema, buildView, startBuild } from "@/lib/vdi/templateBuildStart"

export const runtime = "nodejs"

export async function GET() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const builds = await prisma.vdiTemplateBuild.findMany({ where: { tenantId: user.tenantId }, orderBy: { createdAt: "desc" } })
  return NextResponse.json({ data: builds.map(buildView) })
}

async function handlePost(req: Request) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const parsed = buildCreateSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })

  const started = await startBuild(user, parsed.data)
  if (started.ok === false) return NextResponse.json({ error: started.code, ...(started.violations && { violations: started.violations }) }, { status: started.status })
  const { build } = started
  await audit({
    action: "vdi.template.build", category: "vdi", resourceType: "vdi_template_build", resourceId: build.id, resourceName: build.name,
    details: { phase: "started", connectionId: build.connectionId, vdcId: build.vdcId, sourceVmid: build.sourceVmid, vmid: build.vmid },
  })
  return NextResponse.json({ data: buildView(build) }, { status: 201 })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_template_build", action: "vdi.template.build", resourceNameBodyField: "name" }, handlePost)
