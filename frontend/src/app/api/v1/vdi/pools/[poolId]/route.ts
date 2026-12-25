// One VDI pool (roadmap#285): read, change its sizes and protocols, delete.
// Connection, vDC and template are fixed once created. A deletion is handed
// to the reconciler: it destroys the desktops through the capped PVE queue,
// then removes the pool.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { checkDesktopNetworks, checkRdpPool, poolPatchSchema, poolWarnings, rdpRuleChanges } from "@/lib/vdi/api"
import { loadManagedPool, requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { poolView } from "@/lib/vdi/poolView"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ poolId: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { pool, denied } = await loadManagedPool(access.user as VdiUser, (await ctx.params).poolId)
  if (denied) return denied
  const desktops = await prisma.vdiDesktop.findMany({ where: { poolId: pool!.id }, select: { state: true } })
  return NextResponse.json({ data: poolView(pool!, desktops) })
}

async function handlePatch(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser
  const { pool, denied } = await loadManagedPool(user, (await ctx.params).poolId)
  if (denied) return denied

  const parsed = poolPatchSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const patch = parsed.data
  if ((patch.minSize ?? pool!.minSize) > (patch.maxSize ?? pool!.maxSize)) return vdiCode("min_above_max", 400)
  if (pool!.deletingAt) return vdiCode("pool_deleting", 409)
  if (patch.name && patch.name !== pool!.name && await prisma.vdiPool.findFirst({ where: { tenantId: user.tenantId, name: patch.name }, select: { id: true } })) {
    return vdiCode("name_taken", 409)
  }

  const rdp = await checkRdpPool({ ...pool!, ...patch }, rdpRuleChanges(pool!, patch))
  if (rdp.ok === false) return vdiCode(rdp.code, rdp.status)

  // Only when they are sent: a pool whose networks are refused today can still be renamed or paused.
  if (patch.desktopNetworks) {
    const checked = await checkDesktopNetworks({ tenantId: pool!.tenantId, vdcId: pool!.vdcId, desktopNetworks: patch.desktopNetworks })
    if (checked.ok === false) return vdiCode(checked.code, checked.status)
    patch.desktopNetworks = checked.networks
  }

  // Written only over the values the checks above read: two changes made at once
  // must not add up to a pool that neither of them was allowed to make. A change
  // that no check looked at, a rename or a pause, conflicts with nothing but a
  // deletion.
  const sent = (...keys: Array<keyof typeof patch>) => keys.some(k => patch[k] !== undefined)
  const { protocols, desktopNetworks, namePattern, minSize, maxSize } = pool!
  const asRead = {
    id: pool!.id,
    tenantId: user.tenantId,
    deletingAt: null,
    ...(sent("protocols", "desktopNetworks", "namePattern", "maxSize") && { protocols: { equals: protocols }, desktopNetworks: { equals: desktopNetworks }, namePattern, maxSize }),
    ...(sent("minSize", "maxSize") && { minSize, maxSize }),
  }
  // Prisma counts nothing for an empty change, which is no conflict.
  if (Object.keys(patch).length > 0 && (await prisma.vdiPool.updateMany({ where: asRead, data: patch })).count === 0) {
    const now = await loadManagedPool(user, pool!.id)
    return now.denied ?? vdiCode(now.pool!.deletingAt ? "pool_deleting" : "pool_changed", 409)
  }
  const updated = await prisma.vdiPool.findUniqueOrThrow({ where: { id: pool!.id } })
  await audit({ action: "vdi.pool.update", category: "vdi", resourceType: "vdi_pool", resourceId: updated.id, resourceName: updated.name, details: { changes: patch } })
  const desktops = await prisma.vdiDesktop.findMany({ where: { poolId: updated.id }, select: { state: true } })
  return NextResponse.json({ data: { ...poolView(updated, desktops), warnings: await poolWarnings(user, updated.desktopNetworks) } })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { pool, denied } = await loadManagedPool(access.user as VdiUser, (await ctx.params).poolId)
  if (denied) return denied

  const [, desktops] = await prisma.$transaction([
    prisma.vdiPool.update({ where: { id: pool!.id }, data: { enabled: false, deletingAt: pool!.deletingAt ?? new Date() } }),
    prisma.vdiDesktop.updateMany({ where: { poolId: pool!.id, state: { not: "deleting" } }, data: { state: "deleting" } }),
  ])
  await audit({ action: "vdi.pool.delete", category: "vdi", resourceType: "vdi_pool", resourceId: pool!.id, resourceName: pool!.name, details: { desktops: desktops.count } })
  return NextResponse.json({ data: { id: pool!.id, deleting: true } }, { status: 202 })
}

export const PATCH = withAudit({ category: "vdi", resourceType: "vdi_pool", resourceParam: "poolId", action: "vdi.pool.update" }, handlePatch)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_pool", resourceParam: "poolId", action: "vdi.pool.delete" }, handleDelete)
