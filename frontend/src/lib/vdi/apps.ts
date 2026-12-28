/**
 * The published applications of the pools of type `apps` (roadmap#285): who may
 * open which, and whether a server holds one as it is now.
 */
import { createHash, randomBytes } from "node:crypto"

import type { VdiApp, VdiDesktop, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { names } from "./entitlements"
import type { VdiPrincipal } from "./principal"

/** Ours in the allow list of Windows: ProxCenter only writes and deletes aliases that start so. */
export const newAlias = () => `pxc-${randomBytes(6).toString("hex")}`

/** What a server has to be told again when it changes. As JSON: no text can pass from a field to the next. */
export const appDigest = ({ path, args, name }: Pick<VdiApp, "path" | "args" | "name">) =>
  createHash("sha256").update(JSON.stringify([path, args, name])).digest("hex")

/** Without its picture, which only a list of them needs. */
export type OpenableApp = Omit<VdiApp, "icon">

/** The applications the principal may open, by name, each with its pool. */
export async function entitledApps(p: VdiPrincipal): Promise<(OpenableApp & { pool: VdiPool })[]> {
  const apps = await prisma.vdiApp.findMany({
    where: { enabled: true, pool: { tenantId: p.tenantId, type: "apps", enabled: true, deletingAt: null } },
    omit: { icon: true },
    include: { pool: true, entitlements: { select: { vdiUserId: true, realmId: true, groupRef: true } } },
    orderBy: { name: "asc" },
  })
  return apps.filter(app => app.entitlements.some(e => names(e, p))).map(({ entitlements: _e, ...app }) => app)
}

type Published = { digest?: unknown; present?: unknown }
type Server = Pick<VdiDesktop, "publishedApps">
type Version = Pick<VdiApp, "alias" | "path" | "args" | "name">

/** What the server said of this very version, undefined when it does not have it. */
export function publishedEntry({ publishedApps }: Server, app: Version): Published | undefined {
  const entry = (publishedApps as Record<string, Published | null> | null)?.[app.alias]
  return entry?.digest === appDigest(app) ? entry : undefined
}

/** Did the server take this very version, and find its program? */
export const holds = (server: Server, app: Version): boolean => publishedEntry(server, app)?.present === true
/** Did it take it, and not find its program? */
export const lacksProgram = (server: Server, app: Version): boolean => publishedEntry(server, app)?.present === false
