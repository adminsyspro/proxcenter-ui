// The update of a pool to another version of its template (roadmap#285): asked for,
// now or at a date, or cancelled, before its time or on its way. One at a time.
import { NextResponse } from "next/server"

import { withAudit } from "@/lib/audit/withAudit"
import { loadManagedPool, requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { askUpdate, cancelUpdate, poolUpdateSchema } from "@/lib/vdi/poolUpdateStart"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ poolId: string }> }

async function handlePost(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser
  const { pool, denied } = await loadManagedPool(user, (await ctx.params).poolId)
  if (denied) return denied
  const parsed = poolUpdateSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const asked = await askUpdate(user, pool!, parsed.data)
  if (asked.ok === false) return vdiCode(asked.code, asked.status)
  const { id, state, version, startAt } = asked.update
  return NextResponse.json({ data: { id, state, version, startAt } }, { status: 201 })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { pool, denied } = await loadManagedPool(access.user as VdiUser, (await ctx.params).poolId)
  if (denied) return denied
  return (await cancelUpdate(pool!)) ? NextResponse.json({ data: { cancelled: true } }) : vdiCode("no_update", 409)
}

const spec = { category: "vdi", resourceType: "vdi_pool", resourceParam: "poolId", action: "vdi.pool.version" } as const
export const POST = withAudit(spec, handlePost)
export const DELETE = withAudit(spec, handleDelete)
