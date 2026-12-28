// The applications of a pool (roadmap#285): the list, with where each one is published,
// and new ones, all of a call or none. The program of one that comes without an icon is
// looked for on a ready server. The servers are given the new list at once, and the
// answer does not wait for them.
import { randomUUID } from "node:crypto"

import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { appsCreateSchema } from "@/lib/vdi/api"
import { addApps, appViews, auditedApp, catalogueRefusal, loadAppsPool, lookForPrograms, refuseApp } from "@/lib/vdi/appCatalogue"
import { iconFromUri } from "@/lib/vdi/appIcon"
import { newAlias } from "@/lib/vdi/apps"
import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { publishNow } from "@/lib/vdi/serverActions"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ poolId: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const managed = await loadAppsPool(access.user as VdiUser, ctx.params)
  if ("denied" in managed) return managed.denied
  return NextResponse.json({ data: await appViews(managed.pool.id) })
}

async function handlePost(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const managed = await loadAppsPool(access.user as VdiUser, ctx.params)
  if ("denied" in managed) return managed.denied
  const { pool } = managed
  const parsed = appsCreateSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const asked = parsed.data.apps.map(app => ({ ...app, id: randomUUID(), alias: newAlias() }))

  // Looked at again once they are written: here it spares the wait for a server.
  const refusal = await catalogueRefusal(pool.id, asked)
  if (refusal) return refuseApp(refusal)
  const found = await lookForPrograms(pool, asked.filter(app => !app.icon).map(app => app.path))
  if (typeof found === "string") return refuseApp(found)
  const apps = await Promise.all(asked.map(async app => {
    const icon = app.icon ? await iconFromUri(app.icon) : found.get(app.path)
    return { ...app, icon: icon ? new Uint8Array(icon) : null }
  }))

  const added = await addApps(pool.id, apps)
  if (typeof added === "string") return refuseApp(added)
  publishNow(pool.id)
  for (const app of added) {
    const about = auditedApp(pool, app)
    await audit({ action: "vdi.app.create", ...about, details: { ...about.details, path: app.path } })
  }
  return NextResponse.json({ data: await appViews(pool.id, added.map(app => app.id)) }, { status: 201 })
}

// Arguments are free text, where a password may be.
export const POST = withAudit({ category: "vdi", resourceType: "vdi_pool", resourceParam: "poolId", action: "vdi.app.create", omitRequest: true }, handlePost)
