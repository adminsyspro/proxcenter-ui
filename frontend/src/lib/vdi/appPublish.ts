/**
 * Giving the applications of a pool to its servers (roadmap#285): an administrator's
 * change reaches them at once (`publishNow` of serverActions.ts), and the reconciler
 * looks after the rest (appsServers.ts). Both go through `publishTo`, in the turn of
 * the server.
 *
 * `publishedApps` says what a server holds, and people are sent there on its word: a
 * version is in it only once Windows has confirmed it. From before Windows is asked
 * until it has answered, only what the change leaves alone stays, beside the number of
 * the attempt. An answer that is lost leaves it so: the new list may be there or not.
 *
 * Windows writes no list whose number is lower than one it has seen: a script that was
 * given up, and runs late, cannot undo what a newer one wrote.
 */
import type { Prisma, VdiApp, VdiDesktop, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { appDigest, publishedEntry } from "./apps"
import { lockRow } from "./rowLock"
import type { publishApps } from "./windowsGuest"

export type PublishedApp = Pick<VdiApp, "alias" | "name" | "path" | "args">
type Server = Pick<VdiDesktop, "publishedApps" | "appsWrittenAt">

/** Somebody may have changed Windows, or put back an older disk of the server. */
const CHECK_AGAIN_MS = 60 * 60_000
/** A program that is being installed. */
const MISSING_AGAIN_MS = 10 * 60_000
/** The last number, beside the aliases, which all start with pxc-: of an attempt whose end is not known, or of the list Windows has. */
const ATTEMPT = "attempt"
const WRITTEN = "written"

/** What the servers of a pool must allow. */
export const enabledApps = (poolId: string, db: Prisma.TransactionClient = prisma): Promise<PublishedApp[]> =>
  db.vdiApp.findMany({ where: { poolId, enabled: true }, select: { alias: true, name: true, path: true, args: true } })

/** Is the server to be given `apps`, the enabled applications of its pool? */
export function publishDue(server: Server, apps: PublishedApp[], now: Date): boolean {
  const { publishedApps, appsWrittenAt } = server
  if (!publishedApps || !appsWrittenAt || ATTEMPT in (publishedApps as Prisma.JsonObject)) return true
  const entries = apps.map(app => publishedEntry(server, app))
  if (Object.keys(publishedApps).filter(key => key !== WRITTEN).length !== apps.length || entries.includes(undefined)) return true
  return now.getTime() - appsWrittenAt.getTime() >= (entries.every(e => e?.present === true) ? CHECK_AGAIN_MS : MISSING_AGAIN_MS)
}

/** The row of a ready server, held: null for one that is no longer. */
async function heldServer(tx: Prisma.TransactionClient, id: string): Promise<Server | null> {
  await lockRow(tx, "vdi_desktops", id, "UPDATE")
  return tx.vdiDesktop.findFirst({ where: { id, state: "ready" }, select: { publishedApps: true, appsWrittenAt: true } })
}

/** Milliseconds of the clock every ProxCenter shares, and above the number before in any case. */
async function nextRevision(tx: Prisma.TransactionClient, server: Server): Promise<number> {
  const [{ ms }] = await tx.$queryRaw<{ ms: number }[]>`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`
  const before = server.publishedApps as Prisma.JsonObject | null
  const last = before?.[ATTEMPT] ?? before?.[WRITTEN]
  return typeof last === "number" ? Math.max(ms, last + 1) : ms
}

/**
 * The list to write and its number, taken with the row held: the last number has the
 * last list. Leaves the server only what the list does not change: that is there
 * whether it was written or not. Null when there is nothing to do.
 */
const startAttempt = (poolId: string, id: string, now: Date) => prisma.$transaction(async tx => {
  const server = await heldServer(tx, id)
  const apps = server && (await enabledApps(poolId, tx))
  if (!server || !apps || !publishDue(server, apps, now)) return null
  const revision = await nextRevision(tx, server)
  const kept = Object.fromEntries(apps.flatMap(app => {
    const entry = publishedEntry(server, app)
    return entry ? [[app.alias, entry]] : []
  }))
  await tx.vdiDesktop.update({ where: { id }, data: { publishedApps: { ...kept, [ATTEMPT]: revision } as Prisma.InputJsonObject } })
  return { apps, revision }
})

/**
 * Keeps what Windows took. Not over a newer attempt, whose list Windows has or will
 * have, nor on a server that is being destroyed, or went missing meanwhile.
 */
const endAttempt = (id: string, revision: number, apps: PublishedApp[], missing: string[], now: Date) => prisma.$transaction(async tx => {
  const server = await heldServer(tx, id)
  if ((server?.publishedApps as Prisma.JsonObject | null)?.[ATTEMPT] !== revision) return
  const entries = Object.fromEntries(apps.map(app => [app.alias, { digest: appDigest(app), present: !missing.includes(app.alias) }]))
  await tx.vdiDesktop.update({ where: { id }, data: { publishedApps: { ...entries, [WRITTEN]: revision }, appsWrittenAt: now } })
})

/**
 * Gives the enabled applications of the pool to a ready server whose role is in
 * service, by `ask`, and keeps what it took. To be called in the turn of the server.
 * Nothing is asked when another publication has just done it, or of a server that is
 * being destroyed. Throws when it is not known to be done: what was asked, or its
 * answer, failed. The server then stays in doubt, and is due.
 */
export async function publishTo(
  pool: Pick<VdiPool, "id">,
  server: Pick<VdiDesktop, "id">,
  ask: (apps: PublishedApp[], revision: number) => ReturnType<typeof publishApps>,
  now: () => Date = () => new Date(),
): Promise<void> {
  const attempt = await startAttempt(pool.id, server.id, now())
  if (!attempt) return
  const done = await ask(attempt.apps, attempt.revision)
  if (done.ok === false) throw new Error(done.detail)
  await endAttempt(server.id, attempt.revision, attempt.apps, done.missing, now())
}
