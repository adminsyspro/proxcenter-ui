/**
 * The sessions of a desktop and its state change together (roadmap#285): the
 * desktop is `in_use` as long as one of its sessions is open. Every start and
 * end goes through here, one at a time per desktop: otherwise a session ended
 * while it starts, or two ended together, would leave the desktop `in_use` for
 * ever, and a start during the last end would leave it free under its user.
 * What the licence counts, the people connected, is written along with them.
 */
import type { Prisma } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"
import { recordPeople } from "@/lib/license/usage/store"

import { markUsed, withPlaces } from "./appPlaces"
import { MAX_SESSION_APPS } from "./broker/schemas"

/** Runs `change` in a transaction no other start or end on the desktop runs beside. */
function changeSessions<T>(desktopId: string, change: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vdi-sessions:${desktopId}`}))`
    return change(tx)
  })
}

const createRow = (tx: Prisma.TransactionClient, data: Prisma.VdiSessionUncheckedCreateInput) =>
  tx.vdiSession.create({ data, include: { desktop: { include: { pool: { select: { id: true, tenantId: true } } } } } })

/** Write an open session, and its desktop in use. */
export function openSessionRow(data: Prisma.VdiSessionUncheckedCreateInput) {
  return changeSessions(data.desktopId, async tx => {
    const session = await createRow(tx, data)
    await tx.vdiDesktop.updateMany({ where: { id: data.desktopId, state: "assigned" }, data: { state: "in_use" } })
    await recordPeople(tx)
    return session
  })
}

type OpenSession = { id: string; vdiUserId: string }

/** Somebody on the servers of a pool of applications. */
export type PoolPerson = { poolId: string; sid: string; vdiUserId: string }

/** The open sessions of a person: by their SID, or by the portal user once the account, which has the SID, was deleted. */
export const personSessions = ({ poolId, sid, vdiUserId }: PoolPerson, db: Prisma.TransactionClient = prisma): Promise<OpenSession[]> =>
  db.vdiSession.findMany({
    where: { endedAt: null, OR: [{ serverAccount: { poolId, sid } }, { serverAccountId: null, vdiUserId, desktop: { poolId } }] },
    select: { id: true, vdiUserId: true },
  })

/**
 * Write an open session on a server of applications, which stays `ready`, with the place it
 * is opened with: nothing can take that place away in between. `others` are the sessions
 * this person had open then, for the caller to end: of two openings at once, the second one
 * finds the first. `mayOpen` says if it goes on beside them.
 */
export function openServerSessionRow(
  person: PoolPerson,
  data: Prisma.VdiSessionUncheckedCreateInput & { serverAccountId: string },
  mayOpen: (others: OpenSession[]) => boolean,
) {
  return withPlaces(person.poolId, async tx => {
    const others = await personSessions(person, tx)
    if (!mayOpen(others)) return "elsewhere"
    if (!(await markUsed(data.serverAccountId, tx))) return "no_place"
    const session = await createRow(tx, data)
    await recordPeople(tx)
    return { session, others }
  })
}

/** Keep the name of an application opened in session `id`, the same one once in a row; false when the session is no longer open. */
export function addSessionApp({ id, desktopId }: { id: string; desktopId: string }, name: string): Promise<boolean> {
  return changeSessions(desktopId, async tx => {
    const session = await tx.vdiSession.findFirst({ where: { id, endedAt: null }, select: { apps: true } })
    if (!session) return false
    if (session.apps.at(-1) !== name) await tx.vdiSession.update({ where: { id }, data: { apps: [...session.apps, name].slice(-MAX_SESSION_APPS) } })
    return true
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
    await recordPeople(tx, id)
    return true
  })
}
