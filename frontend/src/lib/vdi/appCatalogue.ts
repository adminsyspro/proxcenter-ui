/**
 * The catalogue of a pool of applications, for its routes (roadmap#285): what may be
 * added or changed, the program looked for on a server, and what an administrator sees.
 * An alias never leaves here: it is for Windows and for the tickets.
 */
import type { Prisma, VdiApp, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { appIcon, iconUri } from "./appIcon"
import { holds, lacksProgram } from "./apps"
import { APPS_LIMITS, isApps } from "./appsPool"
import { loadManagedPool, vdiCode, type VdiUser } from "./guard"
import { lockRow } from "./rowLock"
import { askReadyServer } from "./serverActions"
import { publishable, type PublishedApp, readPrograms, readStartMenu } from "./windowsGuest"

type Denied = { denied: Response }

/** `loadManagedPool` for a route that is about applications. */
export async function loadAppsPool(user: VdiUser, params: Promise<{ poolId: string }>): Promise<Denied | { pool: VdiPool }> {
  const { pool, denied } = await loadManagedPool(user, (await params).poolId)
  if (denied) return { denied }
  return isApps(pool!) ? { pool: pool! } : { denied: vdiCode("not_an_apps_pool", 409) }
}

/** The same, with one application of that pool. */
export async function loadApp(user: VdiUser, params: Promise<{ poolId: string; appId: string }>): Promise<Denied | { pool: VdiPool; app: VdiApp }> {
  const managed = await loadAppsPool(user, params)
  if ("denied" in managed) return managed
  const app = await prisma.vdiApp.findFirst({ where: { id: (await params).appId, poolId: managed.pool.id } })
  return app ? { ...managed, app } : { denied: vdiCode("not_found", 404) }
}

/** What the audit rows of an application have in common. */
export const auditedApp = (pool: VdiPool, app: Pick<VdiApp, "id" | "name">) =>
  ({ category: "vdi", resourceType: "vdi_app", resourceId: app.id, resourceName: app.name, details: { poolId: pool.id, poolName: pool.name } }) as const

const STATUS = { pool_deleting: 409, too_many_apps: 409, name_taken: 409, apps_too_long: 409, not_found: 404, no_ready_server: 409, program_not_found: 409, server_silent: 503 } as const
export type AppRefusal = keyof typeof STATUS
export const refuseApp = (code: AppRefusal) => vdiCode(code, STATUS[code])

/** Why the pool cannot have `wanted` beside its applications, but for the one they replace. Disabled ones count: turning one on never fails. */
export async function catalogueRefusal(poolId: string, wanted: PublishedApp[], replaced?: string, db: Prisma.TransactionClient = prisma): Promise<AppRefusal | null> {
  const pool = await db.vdiPool.findUnique({ where: { id: poolId }, select: { deletingAt: true, apps: { select: { id: true, alias: true, name: true, path: true, args: true } } } })
  if (!pool || pool.deletingAt) return "pool_deleting"
  const all = [...pool.apps.filter(a => a.id !== replaced), ...wanted]
  if (all.length > APPS_LIMITS.apps) return "too_many_apps"
  // To the letter, as the database compares them.
  if (new Set(all.map(a => a.name)).size !== all.length) return "name_taken"
  return publishable(all) ? null : "apps_too_long"
}

/** Runs `write` with the row of the pool held: two changes at once cannot pass each other's checks. */
async function changeCatalogue<T>(poolId: string, write: (tx: Prisma.TransactionClient) => Promise<T | AppRefusal>): Promise<T | AppRefusal> {
  try {
    return await prisma.$transaction(async tx => {
      await lockRow(tx, "vdi_pools", poolId, "UPDATE")
      return write(tx)
    })
  } catch (e: unknown) {
    if ((e as { code?: string } | null)?.code === "P2002") return "name_taken"
    throw e
  }
}

/** All of them, or none. */
export const addApps = (poolId: string, apps: (Omit<Prisma.VdiAppCreateManyInput, "poolId" | "args"> & PublishedApp)[]) =>
  changeCatalogue(poolId, async tx =>
    (await catalogueRefusal(poolId, apps, undefined, tx)) ?? (await tx.vdiApp.createManyAndReturn({ data: apps.map(app => ({ ...app, poolId })), select: { id: true, name: true, path: true } })))

/**
 * `program`: the icon and the identity that go with the path of `change`. They are
 * written when it changes the program that is there by now, not the one that was read:
 * another change may have come in between.
 */
export const changeApp = (
  { id, poolId }: Pick<VdiApp, "id" | "poolId">,
  change: Partial<Pick<VdiApp, "name" | "path" | "args" | "enabled">>,
  program: Pick<VdiApp, "icon" | "identity">,
) =>
  changeCatalogue(poolId, async tx => {
    const app = await tx.vdiApp.findUnique({ where: { id } })
    if (!app) return "not_found"
    const { icon, identity } = change.path && !sameProgram(change.path, app.path) ? program : app
    return (await catalogueRefusal(poolId, [{ ...app, ...change }], id, tx)) ?? (await tx.vdiApp.update({ where: { id }, data: { ...change, icon, identity } }))
  })

/** The icons of programs that a ready server has, by path; all of them are there, or it is refused. */
export async function lookForPrograms(pool: VdiPool, paths: string[]): Promise<Map<string, Buffer | null> | AppRefusal> {
  if (paths.length === 0) return new Map()
  const asked = [...new Set(paths)]
  const said = await askReadyServer(pool, (target, signal) => readPrograms(target, { paths: asked }, signal))
  if (typeof said === "string") return said
  if (!said.programs.every(p => p.exists)) return "program_not_found"
  return new Map(await Promise.all(asked.map(async (path, i) => [path, await encoded(said.programs[i].icon)] as const)))
}

const encoded = async (icon: string | null) => (icon ? appIcon(Buffer.from(icon, "base64")) : null)

/** Windows does not tell capitals apart. */
export const sameProgram = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** The Start menu of a ready server. `known`: an application of the pool opens the same program, with the same arguments. */
export async function startMenu(pool: VdiPool) {
  const said = await askReadyServer(pool, readStartMenu)
  if (typeof said === "string") return said
  const apps = await prisma.vdiApp.findMany({ where: { poolId: pool.id }, select: { path: true, args: true } })
  return Promise.all(said.programs.map(async ({ name, path, args, identity, icon }) => ({
    name, path, args, identity, icon: iconUri(await encoded(icon)),
    known: apps.some(app => sameProgram(app.path, path) && app.args === args),
  })))
}

/**
 * The applications of the pool as an administrator sees them, by name; only those of
 * `ids` when given. `servers`: how many are ready, how many of these hold it as it is
 * now, and how many were given it and do not have its program.
 */
export async function appViews(poolId: string, ids?: string[]) {
  const [apps, servers] = await Promise.all([
    prisma.vdiApp.findMany({ where: { poolId, ...(ids && { id: { in: ids } }) }, include: { _count: { select: { entitlements: true } } }, orderBy: { name: "asc" } }),
    prisma.vdiDesktop.findMany({ where: { poolId, state: "ready" }, select: { publishedApps: true } }),
  ])
  return apps.map(app => ({
    id: app.id, name: app.name, path: app.path, args: app.args, enabled: app.enabled, icon: iconUri(app.icon), entitlements: app._count.entitlements,
    servers: { ready: servers.length, holding: servers.filter(s => holds(s, app)).length, missing: servers.filter(s => lacksProgram(s, app)).length },
  }))
}
