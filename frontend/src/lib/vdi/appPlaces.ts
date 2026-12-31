/**
 * The places of the people on the servers of a pool of applications (roadmap#285). A
 * person is a domain account, by its SID, whatever the realm they come by: one place, on
 * one server of the pool. It is reserved before anything long is done, for RESERVED_MS,
 * and kept until Windows no longer shows them: a session that is cut off keeps its
 * memory, and maybe work that was not saved.
 *
 * Order of the locks. Whatever takes, frees or gives back places, any write to several
 * accounts at once, and the deletion of a server, which takes its accounts with it, first
 * takes the lock of the pool (`lockPlaces`), then the rows. These are, beside this file:
 * the start of a session (sessionState.ts), the accounts let in and taken out
 * (appAccounts.ts), and the servers that go away: destroyed (reconciler.ts), forgotten
 * with their computer (forgetComputers.ts), given up with their pool (abandonPools.ts).
 * The holders of the row of a pool (appCatalogue.ts, poolDomain.ts) or of a server
 * (appPublish.ts) never ask for that lock, so nobody waits in a circle. Nor may they.
 *
 * `heldUntil` is written by the ProxCenter of an opening and compared by the one that
 * looks at the servers: it goes by the clock of the database on both sides.
 */
import type { Prisma, VdiDesktop, VdiPool, VdiServerAccount, VdiUser } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { holds, type OpenableApp } from "./apps"
import { APPS_LIMITS, seenLately, storedInfo, wentMissing } from "./appsPool"
import { databaseNow } from "./databaseClock"
import { knownByAddress, sameAddress } from "./directory"
import { logVdiFailure } from "./log"
import { lockRow } from "./rowLock"
import type { ServerSession } from "./windowsGuest"

/** For the tries of a portal, up to a session that Windows shows. */
const RESERVED_MS = 3 * 60_000

const PLACED = { placeAt: { not: null } } satisfies Prisma.VdiServerAccountWhereInput
const NO_PLACE = { placeAt: null, heldUntil: null, usedAt: null }
const NO_SESSION = { sessions: { none: { endedAt: null } } } satisfies Prisma.VdiServerAccountWhereInput
/** A reservation that has opened nothing yet: Windows has nothing of theirs. */
const UNUSED = { ...PLACED, usedAt: null, ...NO_SESSION } satisfies Prisma.VdiServerAccountWhereInput

export type Person = { sid: string; accountName: string; vdiUserId: string }
export type PlaceResult =
  | { ok: true; server: VdiDesktop; account: VdiServerAccount }
  // `server`: the one that has the place of this person and lacks the application. It may be off, and not get it then.
  | { ok: false; code: "app_not_ready"; server?: VdiDesktop }
  | { ok: false; code: "apps_full" | "apps_unavailable" | "signed_out" }

/** Holds the places of these pools until the end of the transaction, taken in one order whoever asks. To be called before any row is held. */
export async function lockPlaces(tx: Prisma.TransactionClient, poolIds: string[]): Promise<void> {
  for (const id of [...new Set(poolIds)].sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vdi-places:${id}`}))`
}

/** Runs `work` in a transaction that nothing else about the places of the pool runs beside. */
export function withPlaces<T>(poolId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    await lockPlaces(tx, [poolId])
    return work(tx)
  })
}

/** What the choice of a server reads of it. */
const STORED = { id: true, poolId: true, state: true, error: true, rdpCertFingerprint: true, maintenanceAt: true, serverSeenAt: true, serverInfo: true, publishedApps: true } satisfies Prisma.VdiDesktopSelect
type StoredServer = Pick<VdiDesktop, keyof typeof STORED>

/** Not one that is being destroyed, nor one that failed for good. */
const mayComeBack = (server: StoredServer) => server.state === "ready" || wentMissing({ type: "apps" }, server)

const OPEN_SESSIONS = { select: { sessions: { where: { endedAt: null } } } } satisfies Prisma.VdiServerAccountCountOutputTypeDefaultArgs
/** An account that has a place on `desktop`. */
type Place<T extends StoredServer = StoredServer> = Pick<VdiServerAccount, "sid" | "usedAt"> & { desktop: T; _count: { sessions: number } }

/** Does this place count? See `standingPlaces`. */
const stands = ({ desktop, usedAt, _count }: Place, except?: string) =>
  mayComeBack(desktop) && (usedAt !== null || _count.sessions > 0 || (desktop.id !== except && seenLately(desktop)))

/**
 * The places these people have in the pool. One on a server that will not come back counts
 * for nothing, nor does a reservation that has opened nothing yet on one that says nothing:
 * whoever keeps trying would never leave a server that hangs. Nor such a reservation on
 * `except`. Those are cleared here, as the database refuses a second place beside them.
 * `left`: the servers they were on.
 */
async function standingPlaces(tx: Prisma.TransactionClient, poolId: string, sids: string[], except?: string) {
  const places = await tx.vdiServerAccount.findMany({
    where: { poolId, sid: { in: sids }, ...PLACED },
    include: { desktop: true, _count: OPEN_SESSIONS },
  })
  const over = places.filter(p => !stands(p, except))
  await tx.vdiServerAccount.updateMany({ where: { id: { in: over.map(p => p.id) } }, data: NO_PLACE })
  return { standing: places.filter(p => !over.includes(p)), left: over.map(p => p.desktopId) }
}

const LAST_SEEN_FIRST = { serverSeenAt: { sort: "desc", nulls: "last" } } satisfies Prisma.VdiDesktopOrderByWithRelationInput
/**
 * The server this person is on, of a pool: that of their place, else the one whose last look
 * shows them, the first of `servers`. They may be at work there without a place: the row of
 * an account goes with its rights, not its session. `standing`: places that stand already,
 * not judged again here: with time, the answer could change.
 */
const ownServer = <T extends StoredServer>(standing: Place<T>[], servers: T[], sid: string): T | undefined =>
  standing.find(p => p.sid === sid)?.desktop ?? servers.find(d => mayComeBack(d) && storedInfo(d)?.sessions.some(s => s.sid === sid))

/** Is it open to new people, places apart? */
const takesNewPeople = (server: StoredServer) => server.state === "ready" && server.maintenanceAt === null && storedInfo(server)?.roleInService === true

/** The account of the person on `server`, with a place held from now on. `data`: what a new place changes. */
async function hold(tx: Prisma.TransactionClient, server: VdiDesktop, { sid, accountName, vdiUserId }: Person, data: { placeAt?: Date; usedAt?: Date | null } = {}): Promise<VdiServerAccount> {
  const held = { ...data, accountName, heldUntil: new Date((await databaseNow(tx)).getTime() + RESERVED_MS) }
  const account = await tx.vdiServerAccount.upsert({
    where: { desktopId_sid: { desktopId: server.id, sid } },
    create: { id: crypto.randomUUID(), desktopId: server.id, poolId: server.poolId, sid, ours: false, ...held },
    update: held,
  })
  const link = { accountId: account.id, vdiUserId }
  await tx.vdiServerAccountUser.upsert({ where: { accountId_vdiUserId: link }, create: link, update: {} })
  return account
}

/** The servers open to new people, by name, and how many are there without counting `sid`: those with a place and those of the last look. */
async function openServers(tx: Prisma.TransactionClient, poolId: string, sid: string, except: string | undefined) {
  const servers = await tx.vdiDesktop.findMany({
    where: { poolId, id: { not: except } },
    include: { serverAccounts: { where: PLACED, select: { sid: true } }, pool: { select: { sessionsPerServer: true } } },
    orderBy: { name: "asc" },
  })
  return servers.filter(takesNewPeople).map(({ serverAccounts, pool, ...server }) => {
    const people = new Set([...serverAccounts, ...storedInfo(server)!.sessions].map(p => p.sid))
    people.delete(sid)
    return { server, people: people.size, full: people.size >= (pool.sessionsPerServer ?? APPS_LIMITS.defaultSessions) }
  })
}

/**
 * Of these users of one tenant, those the directory would take for the same person as `user`:
 * it knows by their address, where it may be believed, whoever comes by another realm than
 * its own (domainAccount.ts). A user of a realm of single sign-on whose address may not be
 * is nobody for it.
 */
async function sameAddressAs({ id, tenantId, email }: PortalUser): Promise<string[]> {
  if (!email.trim()) return []
  const believed = { emailVerified: true, realm: { select: { kind: true, emailsVerified: true } } } as const
  const [me, users] = await Promise.all([
    prisma.vdiUser.findUnique({ where: { id }, select: believed }),
    prisma.vdiUser.findMany({ where: { tenantId, serverAccounts: { some: {} } }, select: { id: true, email: true, ...believed } }),
  ])
  if (!me) return []
  const known = knownByAddress(me)
  return users.filter(u => sameAddress(u.email) === sameAddress(email) && (known || (me.realm.kind === "ldap" && knownByAddress(u)))).map(u => u.id)
}

type PortalUser = Pick<VdiUser, "id" | "tenantId" | "email">

/**
 * Where this user already is, by pool: one entry for each SID they may have, undefined when
 * they are nowhere with it. Without the directory it is a guess, by the accounts of their
 * tenant that were theirs or have their address, then by the session they have open: good for
 * what is shown, never to let anybody in.
 */
async function whereabouts(servers: StoredServer[], user: PortalUser): Promise<Map<string, (StoredServer | undefined)[]>> {
  const poolIds = [...new Set(servers.map(s => s.poolId))]
  const vdiUserId = { in: [user.id, ...(await sameAddressAs(user))] }
  const accounts = await prisma.vdiServerAccount.findMany({ where: { users: { some: { vdiUserId } } }, distinct: ["sid"], select: { sid: true } })
  const sids = accounts.map(a => a.sid)
  const [places, sessions] = await Promise.all([
    prisma.vdiServerAccount.findMany({
      where: { poolId: { in: poolIds }, sid: { in: sids }, ...PLACED },
      select: { poolId: true, sid: true, usedAt: true, desktop: { select: STORED }, _count: OPEN_SESSIONS },
    }),
    prisma.vdiSession.findMany({ where: { vdiUserId: user.id, endedAt: null, desktop: { poolId: { in: poolIds } } }, select: { desktopId: true } }),
  ])
  return new Map(poolIds.map(poolId => {
    const here = servers.filter(s => s.poolId === poolId)
    const standing = places.filter(p => p.poolId === poolId && stands(p))
    const inSession = here.find(s => mayComeBack(s) && sessions.some(({ desktopId }) => desktopId === s.id))
    const found = sids.map(sid => ownServer(standing, here, sid) ?? inSession)
    return [poolId, found.length > 0 ? found : [inSession]]
  }))
}

/**
 * What a portal shows as ready to this user, by the rules of `takePlace`: those of `apps`, by
 * their ids, that a server would open for them, a full one too. Only what is stored is read,
 * and nothing is reserved.
 *
 * Whoever is already on a server goes back to it, in maintenance too, and nowhere else while
 * it is missing. One that only lacks the application may be off: the opening then moves them,
 * so another server counts.
 */
export async function appsThatOpen(apps: OpenableApp[], user: PortalUser): Promise<Set<string>> {
  const servers = await prisma.vdiDesktop.findMany({ where: { poolId: { in: [...new Set(apps.map(a => a.poolId))] } }, select: STORED, orderBy: LAST_SEEN_FIRST })
  // Where they are changes nothing while every server they could be on is open to all.
  const own = servers.some(s => mayComeBack(s) && !takesNewPeople(s)) ? await whereabouts(servers, user) : null
  const opens = (app: OpenableApp) => {
    const toAnybody = servers.some(s => s.poolId === app.poolId && takesNewPeople(s) && holds(s, app))
    const theirs = own?.get(app.poolId) ?? [undefined]
    return theirs.some(server => (server ? server.state === "ready" && (toAnybody || holds(server, app)) : toAnybody))
  }
  return new Set(apps.filter(opens).map(a => a.id))
}

/**
 * The place of `person` in the pool, held for RESERVED_MS from now: the one they have,
 * whatever has become of its server since, or one where Windows shows them, or a new one.
 * `app`: null to resume, which gives no new one, and leaves a reservation that has opened
 * nothing yet as it is: there is nothing to resume, and an opening may be under way.
 *
 * `except`: a server that was just found off, or whose VM is not ours, for whoever has used
 * no place on it. When off, `dropPlacesOf` has emptied it, but it was seen a moment ago and
 * looks like the least busy; and a look asked before it went off may be recorded late, and
 * show its people again.
 *
 * A refusal does not hold a place any longer: one that opened nothing ends by itself,
 * and its owner can then go to another server.
 */
export function takePlace({ pool, person, app, except }: { pool: Pick<VdiPool, "id">; person: Person; app: OpenableApp | null; except?: string }): Promise<PlaceResult> {
  return withPlaces(pool.id, async (tx): Promise<PlaceResult> => {
    if (!app) {
      const reserved = await tx.vdiServerAccount.findFirst({ where: { poolId: pool.id, sid: person.sid, ...UNUSED }, include: { desktop: true } })
      if (reserved && mayComeBack(reserved.desktop)) return { ok: false, code: "signed_out" }
    }
    const { standing, left } = await standingPlaces(tx, pool.id, [person.sid], except)
    const server = ownServer(standing, await tx.vdiDesktop.findMany({ where: { poolId: pool.id, id: { not: except } }, orderBy: LAST_SEEN_FIRST }), person.sid)
    if (server) {
      if (server.state !== "ready") return { ok: false, code: "apps_unavailable" }
      if (app && !holds(server, app)) return { ok: false, code: "app_not_ready", server }
      const back = { placeAt: new Date(), usedAt: new Date() }
      return { ok: true, server, account: await hold(tx, server, person, standing.length > 0 ? {} : back) }
    }
    if (!app) return { ok: false, code: "signed_out" }

    const servers = await openServers(tx, pool.id, person.sid, except)
    // One that hangs shows nobody: it must not look like the least busy. The one they have just left comes after the others that do.
    const [best] = servers.filter(s => !s.full && holds(s.server, app))
      .toSorted((a, b) => Number(seenLately(b.server)) - Number(seenLately(a.server)) || Number(left.includes(a.server.id)) - Number(left.includes(b.server.id)) || a.people - b.people)
    if (best) return { ok: true, server: best.server, account: await hold(tx, best.server, person, { placeAt: new Date(), usedAt: null }) }
    if (servers.some(s => holds(s.server, app))) return { ok: false, code: "apps_full" }
    return { ok: false, code: servers.some(s => !s.full) ? "app_not_ready" : "apps_unavailable" }
  })
}

/** A session is opened with this place. False when it is gone. */
export async function markUsed(accountId: string, db: Prisma.TransactionClient = prisma): Promise<boolean> {
  const { count } = await db.vdiServerAccount.updateMany({ where: { id: accountId, ...PLACED }, data: { usedAt: new Date() } })
  return count === 1
}

/** Windows refused the account: it is asked again at the next opening. */
export async function forgetAdmission(accountId: string): Promise<void> {
  await prisma.vdiServerAccount.updateMany({ where: { id: accountId }, data: { admittedAt: null } })
}

/**
 * Proxmox says that the server is off: nobody is on it. Its last look must not say
 * otherwise, as no other comes while it is off: it would call its people back. The row of
 * the server first, then its accounts, as when it is deleted.
 */
export async function dropPlacesOf(serverId: string): Promise<void> {
  const found = await prisma.vdiDesktop.findUnique({ where: { id: serverId }, select: { poolId: true } })
  if (!found) return
  await withPlaces(found.poolId, async tx => {
    await lockRow(tx, "vdi_desktops", serverId, "UPDATE")
    const server = await tx.vdiDesktop.findUnique({ where: { id: serverId }, select: { serverInfo: true } })
    const info = server && storedInfo(server)
    if (info?.sessions.length) {
      await tx.vdiDesktop.update({ where: { id: serverId }, data: { serverInfo: { ...info, sessions: [] } as unknown as Prisma.InputJsonObject } })
    }
    await tx.vdiServerAccount.updateMany({ where: { desktopId: serverId, ...PLACED }, data: NO_PLACE })
  })
}

/**
 * What a look at `server`, asked at `askedAt` by the clock of the database, says of its
 * places. Whoever it does not show loses theirs, unless they came after the question
 * (`heldUntil` is then later), or a portal has them connected. Whoever it shows is there:
 * they get back a place they had lost, unless they have one elsewhere.
 */
export async function settlePlaces(server: Pick<VdiDesktop, "id" | "poolId">, sessions: Pick<ServerSession, "sid">[], askedAt: Date): Promise<void> {
  const sids = [...new Set(sessions.map(s => s.sid))]
  await withPlaces(server.poolId, async tx => {
    const here = { desktopId: server.id }
    await tx.vdiServerAccount.updateMany({ where: { ...here, sid: { notIn: sids }, ...PLACED, heldUntil: { lt: askedAt }, ...NO_SESSION }, data: NO_PLACE })
    await tx.vdiServerAccount.updateMany({ where: { ...here, sid: { in: sids }, ...PLACED, usedAt: null }, data: { usedAt: askedAt } })
    const without = await tx.vdiServerAccount.findMany({ where: { ...here, sid: { in: sids }, placeAt: null }, select: { sid: true } })
    if (without.length === 0) return
    const { standing: elsewhere } = await standingPlaces(tx, server.poolId, without.map(a => a.sid))
    await tx.vdiServerAccount.updateMany({
      where: { ...here, sid: { in: sids, notIn: elsewhere.map(a => a.sid) }, placeAt: null },
      data: { placeAt: askedAt, heldUntil: askedAt, usedAt: askedAt },
    })
  })
}

/** Frees the reservations that ended without anything being opened, on servers that say nothing too. A pool that fails is said, and holds back no other. */
export async function freeUnused(): Promise<void> {
  const unused = { ...UNUSED, heldUntil: { lt: await databaseNow() } } satisfies Prisma.VdiServerAccountWhereInput
  const pools = await prisma.vdiServerAccount.findMany({ where: unused, distinct: ["poolId"], select: { poolId: true } })
  for (const { poolId } of pools) {
    await withPlaces(poolId, tx => tx.vdiServerAccount.updateMany({ where: { ...unused, poolId }, data: NO_PLACE }))
      .catch(e => logVdiFailure(`reservations of pool ${poolId} not freed`, e))
  }
}
