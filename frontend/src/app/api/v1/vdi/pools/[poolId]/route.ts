// One VDI pool (roadmap#285): read, change its sizes and networks, delete.
// Connection, vDC, template and protocols are fixed once created, its domain as
// soon as it has a desktop. A deletion is handed to the reconciler: it destroys
// the desktops through the capped PVE queue, then removes the pool. One of
// applications takes ?force=1 when its servers had people on them at their last look
// (server_has_sessions; one shown off, only if that look is recent), or when one that may
// be on, its VM gone from the inventory included, has not been seen lately (server_silent).
import type { VdiPool } from "@prisma/client"
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { checkDesktopNetworks, checkRdpPool, patchFitsPool, poolPatchSchema, poolWarnings, rdpRuleChanges } from "@/lib/vdi/api"
import { isApps, peopleSeenLately, seenSessions, someSilent } from "@/lib/vdi/appsPool"
import { inventoryNow } from "@/lib/vdi/desktopVm"
import { DomainRefusal } from "@/lib/vdi/domains"
import { loadManagedPool, requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { growthRefusal } from "@/lib/vdi/licence"
import { holdDomain, holdPoolWithoutDesktop } from "@/lib/vdi/poolDomain"
import { filesHaveClipboard } from "@/lib/vdi/poolRules"
import { COUNTED, poolView } from "@/lib/vdi/poolView"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ poolId: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { pool, denied } = await loadManagedPool(access.user as VdiUser, (await ctx.params).poolId)
  if (denied) return denied
  const desktops = await prisma.vdiDesktop.findMany({ where: { poolId: pool!.id }, select: COUNTED })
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
  if (!patchFitsPool(pool!, parsed.data)) return NextResponse.json({ error: "invalid_input" }, { status: 400 })
  // The number of servers is stored as both sizes, so every rule on sizes applies to it.
  const { serverCount, ...patch } = parsed.data
  if (serverCount !== undefined) patch.minSize = patch.maxSize = serverCount
  // The same as the one read: not a change, whatever becomes of it meanwhile.
  if (patch.domainId === pool!.domainId) delete patch.domainId
  if ((patch.minSize ?? pool!.minSize) > (patch.maxSize ?? pool!.maxSize)) return vdiCode("min_above_max", 400)
  if (!filesHaveClipboard({ ...pool!, ...patch })) return vdiCode("files_need_clipboard", 400)
  if (pool!.deletingAt) return vdiCode("pool_deleting", 409)
  // More desktops, whichever size asks for them.
  const grows = (["minSize", "maxSize", "spareCount"] as const).some(size => (patch[size] ?? 0) > pool![size])
  const refused = grows ? await growthRefusal() : null
  if (refused) return refused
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
  const { desktopNetworks, namePattern, minSize, maxSize, domainId, clipboardToDesktop, clipboardFromDesktop, filesToDesktop, filesFromDesktop } = pool!
  const asRead = {
    id: pool!.id,
    tenantId: user.tenantId,
    deletingAt: null,
    ...(sent("domainId") && { domainId }),
    ...(sent("desktopNetworks", "namePattern", "maxSize", "domainId") && { desktopNetworks: { equals: desktopNetworks }, namePattern, maxSize }),
    ...(sent("minSize", "maxSize") && { minSize, maxSize }),
    ...(sent("clipboardToDesktop", "clipboardFromDesktop", "filesToDesktop", "filesFromDesktop") && { clipboardToDesktop, clipboardFromDesktop, filesToDesktop, filesFromDesktop }),
  }
  let written: number
  try {
    written = await prisma.$transaction(async tx => {
      if (patch.domainId) await holdDomain(tx, patch.domainId, user.tenantId)
      if (sent("domainId")) await holdPoolWithoutDesktop(tx, pool!.id)
      return (await tx.vdiPool.updateMany({ where: asRead, data: patch })).count
    })
  } catch (e) {
    if (e instanceof DomainRefusal) return vdiCode(e.code, e.status)
    throw e
  }
  // Prisma counts nothing for an empty change, which is no conflict.
  if (Object.keys(patch).length > 0 && written === 0) {
    const now = await loadManagedPool(user, pool!.id)
    return now.denied ?? vdiCode(now.pool!.deletingAt ? "pool_deleting" : "pool_changed", 409)
  }
  const updated = await prisma.vdiPool.findUniqueOrThrow({ where: { id: pool!.id } })
  await audit({ action: "vdi.pool.update", category: "vdi", resourceType: "vdi_pool", resourceId: updated.id, resourceName: updated.name, details: { changes: patch } })
  const desktops = await prisma.vdiDesktop.findMany({ where: { poolId: updated.id }, select: COUNTED })
  return NextResponse.json({ data: { ...poolView(updated, desktops), warnings: await poolWarnings(user, updated.desktopNetworks) } })
}

/**
 * Why the servers of a pool are not destroyed without one more word. The last looks are
 * enough: a server at a time is asked when it is deleted by itself. People seen a moment
 * ago count on a server shown off too: the inventory is a cache, and it may be on again.
 */
async function peopleInDoubt(pool: VdiPool): Promise<"server_has_sessions" | "server_silent" | null> {
  if (!isApps(pool)) return null
  const servers = await prisma.vdiDesktop.findMany({ where: { poolId: pool.id }, select: { state: true, error: true, rdpCertFingerprint: true, vmid: true, name: true, serverInfo: true, serverSeenAt: true } })
  const guests = await inventoryNow(pool.connectionId)
  const seenNow = servers.some(d => d.state !== "deleting" && peopleSeenLately(d))
  if (seenNow || seenSessions(servers, guests) > 0) return "server_has_sessions"
  return someSilent(pool, servers, guests) ? "server_silent" : null
}

async function handleDelete(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { pool, denied } = await loadManagedPool(access.user as VdiUser, (await ctx.params).poolId)
  if (denied) return denied

  const doubt = await peopleInDoubt(pool!)
  if (doubt && new URL(req.url).searchParams.get("force") !== "1") return vdiCode(doubt, 409)

  const [, desktops] = await prisma.$transaction([
    prisma.vdiPool.update({ where: { id: pool!.id }, data: { enabled: false, deletingAt: pool!.deletingAt ?? new Date() } }),
    prisma.vdiDesktop.updateMany({ where: { poolId: pool!.id, state: { not: "deleting" } }, data: { state: "deleting" } }),
  ])
  await audit({ action: "vdi.pool.delete", category: "vdi", resourceType: "vdi_pool", resourceId: pool!.id, resourceName: pool!.name, details: { desktops: desktops.count, ...(doubt && { forced: true }) } })
  return NextResponse.json({ data: { id: pool!.id, deleting: true } }, { status: 202 })
}

export const PATCH = withAudit({ category: "vdi", resourceType: "vdi_pool", resourceParam: "poolId", action: "vdi.pool.update" }, handlePatch)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_pool", resourceParam: "poolId", action: "vdi.pool.delete" }, handleDelete)
