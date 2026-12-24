/**
 * The sessions of a desktop and its state change together (roadmap#285): the
 * desktop is `in_use` as long as one of its sessions is open. Every start and
 * end goes through here, one at a time per desktop: otherwise a session ended
 * while it starts, or two ended together, would leave the desktop `in_use` for
 * ever, and a start during the last end would leave it free under its user.
 */
import type { Prisma } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

/** Runs `change` in a transaction no other start or end on the desktop runs beside. */
function changeSessions<T>(desktopId: string, change: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vdi-sessions:${desktopId}`}))`
    return change(tx)
  })
}

/** Write an open session, and its desktop in use. */
export function openSessionRow(data: Prisma.VdiSessionUncheckedCreateInput) {
  return changeSessions(data.desktopId, async tx => {
    const session = await tx.vdiSession.create({
      data,
      include: { desktop: { include: { pool: { select: { id: true, tenantId: true } } } } },
    })
    await tx.vdiDesktop.updateMany({ where: { id: data.desktopId, state: "assigned" }, data: { state: "in_use" } })
    return session
  })
}

/** End session `id`, and give its desktop back to its user after the last one; false when it was already ended or unknown. */
export async function endSessionRow(id: string, closeReason: string, endedAt: Date): Promise<boolean> {
  const session = await prisma.vdiSession.findUnique({ where: { id }, select: { desktopId: true, endedAt: true } })
  if (!session || session.endedAt) return false
  const { desktopId } = session
  return changeSessions(desktopId, async tx => {
    const { count } = await tx.vdiSession.updateMany({ where: { id, endedAt: null }, data: { endedAt, closeReason } })
    if (count === 0) return false
    if ((await tx.vdiSession.count({ where: { desktopId, endedAt: null } })) === 0) {
      await tx.vdiDesktop.updateMany({ where: { id: desktopId, state: "in_use" }, data: { state: "assigned", lastSessionEndAt: endedAt } })
    }
    return true
  })
}
