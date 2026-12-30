// Templates being built from a VM, for the caller's tenant
// (roadmap#285): list, and start one. Option of the licence (vdi), vdi.manage, session
// only (lib/vdi/guard). The request asks Proxmox for the copy; the reconciler
// does the rest (lib/vdi/templateBuild.ts). The source is shown as the
// inventory cache has it, never read per VM. Starting one is also a clone, and
// asks for its right.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { PERMISSIONS } from "@/lib/rbac"
import { holdsOnVm, requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { readGuests } from "@/lib/vdi/reconcilerRuntime"
import { buildCreateSchema, buildView, startBuild } from "@/lib/vdi/templateBuildStart"

export const runtime = "nodejs"

type Build = Awaited<ReturnType<typeof prisma.vdiTemplateBuild.findMany>>[number]

/** The source of each build. In a vDC only while its VM is in the pool of that vDC: the number may be somebody else's since. */
async function sourcesOf(builds: Build[]) {
  const connectionIds = [...new Set(builds.map(b => b.connectionId))]
  const guests = new Map(await Promise.all(connectionIds.map(async id => [id, await readGuests(id).catch(() => null)] as const)))
  const vdcIds = [...new Set(builds.flatMap(b => b.vdcId ?? []))]
  const vdcs = vdcIds.length === 0 ? [] : await prisma.vdc.findMany({ where: { id: { in: vdcIds } }, select: { id: true, pvePoolName: true } })
  const pools = new Map(vdcs.map(v => [v.id, v.pvePoolName]))

  return (b: Build) => {
    const guest = guests.get(b.connectionId)?.get(b.sourceVmid)
    const seen = guest && (b.vdcId === null || (!!guest.pool && guest.pool === pools.get(b.vdcId))) ? guest : null
    return { name: seen?.name ?? null, node: seen?.node ?? b.sourceNode, power: seen?.status ?? "unknown" }
  }
}

export async function GET() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const builds = await prisma.vdiTemplateBuild.findMany({ where: { tenantId: user.tenantId }, orderBy: { createdAt: "desc" } })
  const sourceOf = await sourcesOf(builds)
  return NextResponse.json({ data: builds.map(b => ({ ...buildView(b), source: sourceOf(b) })) })
}

async function handlePost(req: Request) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const parsed = buildCreateSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })

  // The right of the clone route, on that very VM; refused like a VM that does not exist.
  const source = { connectionId: parsed.data.connectionId, node: parsed.data.sourceNode, vmid: parsed.data.sourceVmid }
  if (!(await holdsOnVm(user, source, PERMISSIONS.VM_CLONE))) return vdiCode("not_found", 404)

  const started = await startBuild(user, parsed.data)
  if (started.ok === false) return NextResponse.json({ error: started.code, ...(started.violations && { violations: started.violations }) }, { status: started.status })
  const { build } = started
  // The row says nothing of a Windows yet: which one it is, its copy will tell.
  await audit({
    action: "vdi.template.build", category: "vdi", resourceType: "vdi_template_build", resourceId: build.id, resourceName: build.name,
    details: { phase: "started", connectionId: build.connectionId, vdcId: build.vdcId, sourceVmid: build.sourceVmid, vmid: build.vmid, system: build.system ?? "windows" },
  })
  return NextResponse.json({ data: buildView(build) }, { status: 201 })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_template_build", action: "vdi.template.build", resourceNameBodyField: "name" }, handlePost)
