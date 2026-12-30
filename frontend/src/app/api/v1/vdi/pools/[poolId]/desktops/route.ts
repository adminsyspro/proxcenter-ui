// Desktops of a VDI pool (roadmap#285): list them with their power state
// (read from the inventory cache, never per VM), assign one or free it (which resets it), retry
// one in error, delete one. Retry and delete go through the reconciler. A server of
// applications is put in maintenance, then recreated (retry) or deleted once nobody is
// on it (serverActions.ts). Forget: gives
// up on the computers that desktops without a VM leave in a domain (forgetComputers.ts).
import type { VdiDesktop, VdiPool } from "@prisma/client"
import { NextResponse } from "next/server"
import { z } from "zod"

import { audit } from "@/lib/audit"
import { markAuditExplicit } from "@/lib/audit/scope"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { desktopView, tenantVdiUser } from "@/lib/vdi/api"
import { isApps, wentMissing } from "@/lib/vdi/appsPool"
import { FREE, PREPARED } from "@/lib/vdi/assign"
import { forgetComputers } from "@/lib/vdi/forgetComputers"
import { isProvider } from "@/lib/vdi/portalApi"
import { loadManagedPool, requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { journalName } from "@/lib/vdi/principal"
import { offersRdp } from "@/lib/vdi/rdpSteps"
import { readGuests, withoutVm } from "@/lib/vdi/reconcilerRuntime"
import { takeServerAway, wouldBeReplaced } from "@/lib/vdi/serverActions"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ poolId: string }> }

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("assign"), desktopId: z.string().min(1), vdiUserId: z.string().min(1) }),
  z.object({ action: z.literal("unassign"), desktopId: z.string().min(1) }),
  // `force`: a server of applications that does not answer, or cannot tell whether somebody is on it, once the administrator was told.
  z.strictObject({ action: z.literal("retry"), desktopId: z.string().min(1), force: z.boolean().optional() }),
  z.strictObject({ action: z.literal("delete"), desktopId: z.string().min(1), force: z.boolean().optional() }),
  z.strictObject({ action: z.literal("maintenance"), desktopId: z.string().min(1), on: z.boolean() }),
  // Those the administrator was shown, and no other.
  z.object({ action: z.literal("forget"), desktopIds: z.array(z.string().min(1)).min(1).max(1000) }),
])

/**
 * Cloned, and as far as recorded not started yet. Its VM may be on all the same
 * (a start in flight, or never recorded): the reconciler forces it off before
 * it destroys it.
 */
const WAITS_FOR_BOOT = { state: "provisioning", prepStep: "boot" }

/** The users the desktops are assigned to, as desktopView names them. */
async function assignedUsers(desktops: Array<{ assignedVdiUserId: string | null }>) {
  const ids = [...new Set(desktops.map(d => d.assignedVdiUserId).filter((x): x is string => !!x))]
  return new Map((await prisma.vdiUser.findMany({ where: { id: { in: ids } }, select: { id: true, email: true, displayName: true, realm: { select: { name: true, kind: true } } } })).map(({ realm, ...u }) => [u.id, { ...u, realmName: realm.name, realmKind: realm.kind as "ldap" | "oidc" }]))
}

export async function GET(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { pool, denied } = await loadManagedPool(access.user as VdiUser, (await ctx.params).poolId)
  if (denied) return denied

  const desktops = await prisma.vdiDesktop.findMany({ where: { poolId: pool!.id }, orderBy: [{ name: "asc" }] })
  const vdiUsers = await assignedUsers(desktops)
  const guests = await readGuests(pool!.connectionId).catch(() => null)
  // A desktop has no portal of its own: the one of its open session, named to the provider tenant only.
  const open = isProvider(access.user as VdiUser)
    ? await prisma.vdiSession.findMany({ where: { desktopId: { in: desktops.map(d => d.id) }, endedAt: null, portalId: { not: null } }, orderBy: { startedAt: "desc" }, select: { desktopId: true, portalId: true } })
    : []
  const portalNames = new Map((await prisma.vdiPortal.findMany({ where: { id: { in: open.map(o => o.portalId as string) } }, select: { id: true, name: true } })).map(p => [p.id, p.name]))
  const portalOf = new Map<string, string>()
  for (const o of open) if (!portalOf.has(o.desktopId)) portalOf.set(o.desktopId, portalNames.get(o.portalId as string) ?? "")
  return NextResponse.json({ data: desktops.map(d => ({ ...desktopView(d, guests, vdiUsers, pool!), portalName: portalOf.get(d.id) || null })) })
}

/** The error of a desktop says that its VM was gone: asked again, since one may be back from a backup. */
async function forget(pool: VdiPool, ids: string[]) {
  const rows = await prisma.vdiDesktop.findMany({ where: { poolId: pool.id, id: { in: ids } }, select: { id: true, vmid: true, name: true } })
  const gone = await withoutVm(pool, rows).catch(() => null)
  if (!gone) return vdiCode("inventory_unavailable", 503)
  const forgotten = await forgetComputers(pool, gone)
  return forgotten.length > 0 ? NextResponse.json({ data: { forgotten } }) : vdiCode("computer_not_stuck", 409)
}

type Removal = { ok: true; row: VdiDesktop; forced: boolean } | { ok: false; code: string; status: number }

/**
 * Marks a desktop to be destroyed, for a fresh one (retry) or for good. Written over
 * the state that allowed it only: when somebody changed it meanwhile, the row is read
 * again and its new state decides.
 */
async function remove(pool: VdiPool, row: VdiDesktop | null, action: "retry" | "delete", force: boolean): Promise<Removal> {
  if (!row) return { ok: false, code: "not_found", status: 404 }
  const refuse = (code: string): Removal => ({ ok: false, code, status: 409 })
  const { id, state, prepStep } = row
  const ready = isApps(pool) && state === "ready"
  if (ready && action === "retry" && !(await wouldBeReplaced(pool.id))) return refuse("server_not_replaced")
  if (ready || wentMissing(pool, row)) {
    const away = await takeServerAway(pool, row, force)
    if (away !== "changed") return away.ok === true ? { ok: true, row, forced: away.forced } : refuse(away.code)
  } else {
    const waitsForBoot = state === WAITS_FOR_BOOT.state && prepStep === WAITS_FOR_BOOT.prepStep
    if (state === "provisioning" && !waitsForBoot) return refuse("provisioning")
    if (action === "retry" && state !== "error" && !waitsForBoot) return refuse("not_in_error")
    const { count } = await prisma.vdiDesktop.updateMany({ where: { id, state, prepStep }, data: { state: "deleting" } })
    if (count === 1) return { ok: true, row, forced: false }
  }
  return remove(pool, await prisma.vdiDesktop.findUnique({ where: { id } }), action, force)
}

async function handlePost(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser
  const { pool, denied } = await loadManagedPool(user, (await ctx.params).poolId)
  if (denied) return denied

  const parsed = bodySchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 })
  const body = parsed.data
  if (body.action === "forget") return forget(pool!, body.desktopIds)
  const desktop = await prisma.vdiDesktop.findFirst({ where: { id: body.desktopId, poolId: pool!.id } })
  if (!desktop) return vdiCode("not_found", 404)

  const journal = (action: "vdi.desktop.assign" | "vdi.desktop.unassign" | "vdi.desktop.retry" | "vdi.desktop.delete" | "vdi.server.maintenance", details: Record<string, unknown> = {}) =>
    audit({ action, category: "vdi", resourceType: "vdi_desktop", resourceId: desktop.id, resourceName: desktop.name, details: { poolId: pool!.id, vmid: desktop.vmid, ...details } })

  // An application server is shared: nobody gets it, nobody gives it back.
  if (isApps(pool!) && (body.action === "assign" || body.action === "unassign")) return vdiCode("not_a_desktop", 409)

  if (body.action === "assign") {
    const target = await tenantVdiUser(body.vdiUserId, user.tenantId)
    if (!target) return vdiCode("user_not_found", 404)
    if (await prisma.vdiDesktop.findFirst({ where: { poolId: pool!.id, assignedVdiUserId: target.id, state: { in: ["assigned", "in_use"] } }, select: { id: true } })) {
      return vdiCode("already_assigned", 409)
    }
    const free = { ...FREE, id: desktop.id }
    // As a first connection does (assignDesktop): never one its user could not open.
    const { count } = offersRdp(pool!) ? await prisma.vdiDesktop.updateMany({ where: { ...free, ...PREPARED }, data: { state: "assigned", assignedVdiUserId: target.id } }) : { count: 0 }
    if (count !== 1) return vdiCode((await prisma.vdiDesktop.count({ where: free })) > 0 ? "desktop_not_prepared" : "not_ready", 409)
    await journal("vdi.desktop.assign", { vdiUserId: target.id, userEmail: journalName(target) })
  } else if (body.action === "unassign") {
    if (desktop.state === "in_use") return vdiCode("in_use", 409)
    const { count } = await prisma.vdiDesktop.updateMany({ where: { id: desktop.id, state: "assigned" }, data: { state: "deleting", assignedVdiUserId: null } })
    if (count !== 1) return vdiCode("not_assigned", 409)
    // The VM kept the previous user's files: the reconciler destroys it and clones a fresh one.
    await journal("vdi.desktop.unassign", { vdiUserId: desktop.assignedVdiUserId, reset: true })
  } else if (body.action === "maintenance") {
    if (!isApps(pool!)) return vdiCode("not_an_apps_server", 409)
    const { on } = body
    // It would only be sent away again: the update is what is to be cancelled.
    if (!on && desktop.updateId !== null) return vdiCode("server_updating", 409)
    const { count } = await prisma.vdiDesktop.updateMany({ where: { id: desktop.id, state: "ready", maintenanceAt: on ? null : { not: null } }, data: { maintenanceAt: on ? new Date() : null } })
    if (count === 1) await journal("vdi.server.maintenance", { on })
    else {
      const now = await prisma.vdiDesktop.findUnique({ where: { id: desktop.id }, select: { state: true } })
      if (!now) return vdiCode("not_found", 404)
      if (now.state !== "ready") return vdiCode("server_not_ready", 409)
      // As it was already: no row, where withAudit would write one.
      markAuditExplicit()
    }
  } else {
    const removal = await remove(pool!, desktop, body.action, body.force === true)
    if (removal.ok === false) return vdiCode(removal.code, removal.status)
    const { row, forced } = removal
    const about = body.action === "retry" ? { error: row.error } : { vdiUserId: row.assignedVdiUserId }
    await journal(`vdi.desktop.${body.action}`, { ...about, ...(forced && { forced }) })
  }

  // Never the row itself: it holds the Windows account of the desktop.
  const after = await prisma.vdiDesktop.findUnique({ where: { id: desktop.id } })
  const data = after && desktopView(after, await readGuests(pool!.connectionId).catch(() => null), await assignedUsers([after]), pool!)
  return NextResponse.json({ data })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_desktop", resourceParam: "poolId" }, handlePost)
