// One application of a pool (roadmap#285): change it, turn it on or off, delete it. The
// servers are given the new list at once, and nobody's open session is touched: Windows
// reads the list at an opening.
import type { VdiApp } from "@prisma/client"
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { appPatchSchema } from "@/lib/vdi/api"
import { appViews, auditedApp, catalogueRefusal, changeApp, loadApp, lookForPrograms, refuseApp, sameProgram } from "@/lib/vdi/appCatalogue"
import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { publishNow } from "@/lib/vdi/serverActions"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ poolId: string; appId: string }> }

async function handlePatch(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const managed = await loadApp(access.user as VdiUser, ctx.params)
  if ("denied" in managed) return managed.denied
  const { pool, app } = managed
  const parsed = appPatchSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const { args, ...patch } = parsed.data

  let program: Pick<VdiApp, "icon" | "identity"> = app
  if (patch.path && !sameProgram(patch.path, app.path)) {
    const refusal = await catalogueRefusal(pool.id, [{ ...app, ...parsed.data }], app.id)
    if (refusal) return refuseApp(refusal)
    const found = await lookForPrograms(pool, [patch.path])
    if (typeof found === "string") return refuseApp(found)
    const icon = found.get(patch.path)
    // The identity was that of the other program, in its Start menu entry.
    program = { icon: icon ? new Uint8Array(icon) : null, identity: null }
  }

  const changed = await changeApp(app, parsed.data, program)
  if (typeof changed === "string") return refuseApp(changed)
  publishNow(pool.id)
  const about = auditedApp(pool, changed)
  await audit({ action: "vdi.app.update", ...about, details: { ...about.details, changes: patch, ...(args !== undefined && { argsChanged: true }) } })
  const [view] = await appViews(pool.id, [app.id])
  return NextResponse.json({ data: view })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const managed = await loadApp(access.user as VdiUser, ctx.params)
  if ("denied" in managed) return managed.denied
  const { pool, app } = managed
  if ((await prisma.vdiApp.deleteMany({ where: { id: app.id } })).count === 0) return refuseApp("not_found")
  publishNow(pool.id)
  await audit({ action: "vdi.app.delete", ...auditedApp(pool, app) })
  return NextResponse.json({ data: { id: app.id } })
}

// Arguments are free text, where a password may be.
export const PATCH = withAudit({ category: "vdi", resourceType: "vdi_app", resourceParam: "appId", action: "vdi.app.update", omitRequest: true }, handlePatch)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_app", resourceParam: "appId", action: "vdi.app.delete" }, handleDelete)
