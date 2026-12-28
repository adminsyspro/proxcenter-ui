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

/** The applications the principal may open, by name, each with its pool. */
export async function entitledApps(p: VdiPrincipal): Promise<(VdiApp & { pool: VdiPool })[]> {
  const apps = await prisma.vdiApp.findMany({
    where: { enabled: true, pool: { tenantId: p.tenantId, type: "apps", enabled: true, deletingAt: null } },
    include: { pool: true, entitlements: { select: { vdiUserId: true, realmId: true, groupRef: true } } },
    orderBy: { name: "asc" },
  })
  return apps.filter(app => app.entitlements.some(e => names(e, p))).map(({ entitlements: _e, ...app }) => app)
}

/** Did the server take this very version, and find its program? */
export function holds({ publishedApps }: Pick<VdiDesktop, "publishedApps">, app: Pick<VdiApp, "alias" | "path" | "args" | "name">): boolean {
  const entry = (publishedApps as Record<string, { digest?: unknown; present?: unknown } | null> | null)?.[app.alias]
  return entry?.present === true && entry.digest === appDigest(app)
}
