/**
 * Giving the applications of a pool to its servers (roadmap#285): an administrator's
 * change reaches them at once (`publishNow` of serverActions.ts), and the reconciler
 * looks after the rest (appsServers.ts). Both go through `publishTo`, in the turn of
 * the server.
 *
 * `publishedApps` says what a server holds, and people are sent there on its word: a
 * version is in it only once Windows has confirmed it. From before Windows is asked
 * until it has answered, only what the change leaves alone stays, beside the mark of
 * the attempt. An answer that is lost leaves it so: the new list may be there or not.
 */
import { randomUUID } from "node:crypto"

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
/** Beside the aliases, which all start with pxc-: one more entry than the list has, so publication is due. */
const ATTEMPT = "attempt"

/** What the servers of a pool must allow. */
export const enabledApps = (poolId: string, db: Prisma.TransactionClient = prisma): Promise<PublishedApp[]> =>
  db.vdiApp.findMany({ where: { poolId, enabled: true }, select: { alias: true, name: true, path: true, args: true } })

/** Is the server to be given `apps`, the enabled applications of its pool? */
export function publishDue(server: Server, apps: PublishedApp[], now: Date): boolean {
  const { publishedApps, appsWrittenAt } = server
  if (!publishedApps || !appsWrittenAt) return true
  const entries = apps.map(app => publishedEntry(server, app))
  if (Object.keys(publishedApps).length !== apps.length || entries.includes(undefined)) return true
  return now.getTime() - appsWrittenAt.getTime() >= (entries.every(e => e?.present === true) ? CHECK_AGAIN_MS : MISSING_AGAIN_MS)
}

/** The row of a ready server, held: null for one that is no longer. */
async function heldServer(tx: Prisma.TransactionClient, id: string): Promise<Server | null> {
  await lockRow(tx, "vdi_desktops", id, "UPDATE")
  return tx.vdiDesktop.findFirst({ where: { id, state: "ready" }, select: { publishedApps: true, appsWrittenAt: true } })
}

/** Leaves the server only what `apps` does not change: that is there whether they were written or not. */
async function doubt(tx: Prisma.TransactionClient, id: string, server: Server, apps: PublishedApp[], attempt: string) {
  const kept = Object.fromEntries(apps.flatMap(app => {
    const entry = publishedEntry(server, app)
    return entry ? [[app.alias, entry]] : []
  }))
  await tx.vdiDesktop.update({ where: { id }, data: { publishedApps: { ...kept, [ATTEMPT]: attempt } as Prisma.InputJsonObject } })
}

/** The list to write, read with the row held: the last attempt has the last list. Null when there is nothing to do. */
const startAttempt = (poolId: string, id: string, attempt: string, now: Date) => prisma.$transaction(async tx => {
  const server = await heldServer(tx, id)
  const apps = server && (await enabledApps(poolId, tx))
  if (!server || !apps || !publishDue(server, apps, now)) return null
  await doubt(tx, id, server, apps, attempt)
  return apps
})

/** `missing`: null when nobody knows what the attempt did. A server being destroyed is left as it is. */
const endAttempt = (id: string, attempt: string, apps: PublishedApp[], missing: string[] | null, now: Date) => prisma.$transaction(async tx => {
  const server = await heldServer(tx, id)
  if (!server) return
  // Another ProxCenter began meanwhile: nobody knows which list Windows was given last.
  if ((server.publishedApps as Prisma.JsonObject | null)?.[ATTEMPT] !== attempt) return doubt(tx, id, server, apps, attempt)
  if (!missing) return
  const publishedApps = Object.fromEntries(apps.map(app => [app.alias, { digest: appDigest(app), present: !missing.includes(app.alias) }]))
  await tx.vdiDesktop.update({ where: { id }, data: { publishedApps, appsWrittenAt: now } })
})

/**
 * Gives the enabled applications of the pool to a ready server whose role is in
 * service, by `ask`, and keeps what it took. To be called in the turn of the server.
 * Nothing is asked when another publication has just done it, or of a server that is
 * being destroyed. Throws when it is not known to be done: what was asked, or its answer, failed.
 */
export async function publishTo(
  pool: Pick<VdiPool, "id">,
  server: Pick<VdiDesktop, "id">,
  ask: (apps: PublishedApp[]) => ReturnType<typeof publishApps>,
  now: () => Date = () => new Date(),
): Promise<void> {
  const attempt = randomUUID()
  const apps = await startAttempt(pool.id, server.id, attempt, now())
  if (!apps) return
  let missing: string[] | null = null
  try {
    const done = await ask(apps)
    if (done.ok === false) throw new Error(done.detail)
    missing = done.missing
  } finally {
    await endAttempt(server.id, attempt, apps, missing, now())
  }
}
