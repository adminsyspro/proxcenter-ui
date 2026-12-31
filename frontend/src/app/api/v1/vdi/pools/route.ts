// VDI pools of the caller's tenant (roadmap#285): list and create.
// Option of the licence (vdi), vdi.manage, session only (lib/vdi/guard).
import { randomUUID } from "node:crypto"

import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { checkDesktopNetworks, checkPoolScope, checkRdpPool, poolCreateSchema, poolWarnings } from "@/lib/vdi/api"
import { DomainRefusal } from "@/lib/vdi/domains"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { growthRefusal } from "@/lib/vdi/licence"
import { holdDomain } from "@/lib/vdi/poolDomain"
import { REPLACED, updateView } from "@/lib/vdi/poolUpdateView"
import { redirectionsOf } from "@/lib/vdi/poolRules"
import { COUNTED, poolView } from "@/lib/vdi/poolView"
import { readGuests } from "@/lib/vdi/reconcilerRuntime"

export const runtime = "nodejs"

class TemplateLeaving extends Error {}

export async function GET() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const pools = await prisma.vdiPool.findMany({
    where: { tenantId: user.tenantId },
    include: { desktops: { select: { ...COUNTED, ...REPLACED } }, updates: { orderBy: { createdAt: "desc" }, take: 1 } },
    orderBy: { name: "asc" },
  })
  return NextResponse.json({ data: pools.map(({ desktops, updates: [last], ...p }) => ({ ...poolView(p, desktops), update: updateView({ ...p, desktops }, last) })) })
}

async function handlePost(req: Request) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const parsed = poolCreateSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const input = parsed.data
  const refused = await growthRefusal()
  if (refused) return refused

  const guests = await readGuests(input.connectionId).catch(() => null)
  const scope = await checkPoolScope(user, input, guests)
  if (scope.ok === false) return vdiCode(scope.code, scope.status)
  const protocols = ["rdp"]
  // A pool of applications has as many desktops as servers, and none spare.
  const sizes = input.type === "apps"
    ? { minSize: input.serverCount, maxSize: input.serverCount, spareCount: 0, sessionsPerServer: input.sessionsPerServer, licenseServer: input.licenseServer }
    : { minSize: input.minSize, maxSize: input.maxSize, spareCount: input.spareCount }
  const { idleMinutes, signOutMinutes } = input
  const both = { idleMinutes, signOutMinutes, ...redirectionsOf(input), watermark: input.watermark }
  const rules = input.type === "apps"
    ? { ...both, appsSignOutMinutes: input.appsSignOutMinutes }
    : { ...both, powerPolicy: input.powerPolicy, allowRestart: input.allowRestart }
  const rdp = await checkRdpPool({ ...input, ...sizes, protocols, tenantId: user.tenantId }, { networks: true, template: true, names: true })
  if (rdp.ok === false) return vdiCode(rdp.code, rdp.status)
  const checked = await checkDesktopNetworks({ tenantId: user.tenantId, vdcId: scope.vdcId, desktopNetworks: input.desktopNetworks })
  if (checked.ok === false) return vdiCode(checked.code, checked.status)

  if (await prisma.vdiPool.findFirst({ where: { tenantId: user.tenantId, name: input.name }, select: { id: true } })) {
    return vdiCode("name_taken", 409)
  }

  let pool
  try {
    pool = await prisma.$transaction(async tx => {
      if (input.domainId) await holdDomain(tx, input.domainId, user.tenantId)
      if (await tx.vdiTemplateBuild.count({ where: { connectionId: input.connectionId, vmid: input.templateVmid, step: "deleting" } })) throw new TemplateLeaving()
      return tx.vdiPool.create({
        data: {
          id: randomUUID(),
          tenantId: user.tenantId,
          vdcId: scope.vdcId,
          connectionId: input.connectionId,
          name: input.name,
          type: input.type,
          templateVmid: input.templateVmid,
          templateNode: input.templateNode,
          namePattern: input.namePattern,
          ...sizes,
          ...rules,
          maxConcurrentPerNode: input.maxConcurrentPerNode,
          protocols,
          desktopNetworks: checked.networks,
          domainId: input.domainId,
          enabled: input.enabled,
        },
      })
    })
  } catch (e: unknown) {
    if (e instanceof DomainRefusal) return vdiCode(e.code, e.status)
    if (e instanceof TemplateLeaving) return vdiCode("template_not_found", 404)
    if ((e as { code?: string } | null)?.code === "P2002") return vdiCode("name_taken", 409)
    throw e
  }

  await audit({
    action: "vdi.pool.create", category: "vdi", resourceType: "vdi_pool", resourceId: pool.id, resourceName: pool.name,
    details: { type: pool.type, sessionsPerServer: pool.sessionsPerServer, licenseServer: pool.licenseServer, connectionId: pool.connectionId, vdcId: pool.vdcId, templateVmid: pool.templateVmid, minSize: pool.minSize, maxSize: pool.maxSize, spareCount: pool.spareCount, protocols: pool.protocols, desktopNetworks: pool.desktopNetworks, domainId: pool.domainId, ...rules },
  })
  return NextResponse.json({ data: { ...poolView(pool, []), warnings: await poolWarnings(user, pool.desktopNetworks) } }, { status: 201 })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_pool", action: "vdi.pool.create", resourceNameBodyField: "name" }, handlePost)
