// VDI sessions of the caller's tenant (roadmap#285): who was on which desktop,
// with which protocol, from where and for how long. Newest first, paginated.
import { NextResponse } from "next/server"

import { prisma } from "@/lib/db/prisma"
import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { SESSION_ROW_INCLUDE, toSessionRows } from "@/lib/vdi/sessionRows"

export const runtime = "nodejs"

export async function GET(req: Request) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const q = new URL(req.url).searchParams
  const pageSize = Math.min(100, Math.max(1, Number(q.get("pageSize")) || 25))
  const page = Math.max(1, Number(q.get("page")) || 1)
  const where = {
    desktop: { pool: { tenantId: user.tenantId, ...(q.get("poolId") ? { id: q.get("poolId")! } : {}) } },
    ...(q.get("vdiUserId") ? { vdiUserId: q.get("vdiUserId")! } : {}),
    ...(q.get("open") === "1" ? { endedAt: null } : {}),
  }

  const [total, rows] = await Promise.all([
    prisma.vdiSession.count({ where }),
    prisma.vdiSession.findMany({
      where,
      include: SESSION_ROW_INCLUDE,
      orderBy: { startedAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ])

  return NextResponse.json({
    total,
    page,
    pageSize,
    data: await toSessionRows(rows, user),
  })
}
