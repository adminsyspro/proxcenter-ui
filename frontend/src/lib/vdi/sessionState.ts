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
import { CLOSING_LIMIT_MS, isClosing } from "./poolRules"

/** Runs `change` in a transaction no other start or end on the desktop runs beside. */
function changeSessions<T>(desktopId: string, change: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vdi-sessions:${desktopId}`}))`
    return change(tx)
  })
}

const createRow = (tx: Prisma.TransactionClient, data: Prisma.VdiSessionUncheckedCreateInput) =>
  tx.vdiSession.create({ data, include: { desktop: { include: { pool: { select: { id: true, tenantId: true } } } } } })

/**
 * Write an open session, and its desktop in use. Null while ProxCenter signs its user out or
 * shuts it down (sessionRules.ts), and when it has done so since `signedOutAt` was read from
 * the desktop: what was made ready since is gone.
 */
export function openSessionRow(data: Prisma.VdiSessionUncheckedCreateInput, signedOutAt?: Date | null) {
  return changeSessions(data.desktopId, async tx => {
    const desktop = await tx.vdiDesktop.findUnique({ where: { id: data.desktopId }, select: { closingAt: true, signedOutAt: true } })
    if (desktop && (isClosing(desktop) || (signedOutAt !== undefined && desktop.signedOutAt?.getTime() !== signedOutAt?.getTime()))) return null
    const session = await createRow(tx, data)
    await tx.vdiDesktop.updateMany({ where: { id: data.desktopId, state: "assigned" }, data: { state: "in_use", closingAt: null, askedAt: null, ruleError: null } })
    await recordPeople(tx)
    return session
  })
}

/** An opening is over by then, or was given up: the time it may take, and the portal asking again. */
const ASKED_KEPT_MS = 3 * 60_000

/** Its user asks for the desktop, which may take a while to open: ProxCenter begins nothing with it meanwhile. Null when it is gone. */
export function askForDesktop(desktopId: string) {
  return changeSessions(desktopId, async tx => {
    await tx.vdiDesktop.updateMany({ where: { id: desktopId }, data: { askedAt: new Date() } })
    return tx.vdiDesktop.findUnique({ where: { id: desktopId }, select: { closingAt: true, signedOutAt: true } })
  })
}

/**
 * Take a desktop that nobody is on, to sign its user out or to shut it down: from now on no
 * session opens on it. False when one is open, or asked for and not open yet, or
 * when another process has it already.
 */
export function claimClosing(desktopId: string, still: Prisma.VdiDesktopWhereInput, now: Date): Promise<boolean> {
  return changeSessions(desktopId, async tx => {
    if ((await tx.vdiSession.count({ where: { desktopId, endedAt: null } })) > 0) return false
    const { count } = await tx.vdiDesktop.updateMany({
      where: {
        ...still, id: desktopId, AND: [
          { OR: [{ closingAt: null }, { closingAt: { lt: new Date(now.getTime() - CLOSING_LIMIT_MS) } }] },
          { OR: [{ askedAt: null }, { askedAt: { lt: new Date(now.getTime() - ASKED_KEPT_MS) } }] },
        ],
      },
      data: { closingAt: now },
    })
    return count === 1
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
