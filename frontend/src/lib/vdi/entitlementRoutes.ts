/**
 * What the routes of rights share (roadmap#285): those on a pool of desktops, and those
 * on an application. A right names a VdiUser of the tenant, or an IdP group of one realm
 * (LDAP DN or OIDC group, matched against the groups the portal sent at the sign-in of a
 * user of that realm).
 */
import type { Prisma } from "@prisma/client"
import { NextResponse } from "next/server"
import { z } from "zod"

import { prisma } from "@/lib/db/prisma"

import { tenantVdiUser } from "./api"
import type { Right } from "./entitlements"
import { vdiCode } from "./guard"
import { journalName } from "./principal"

const bodySchema = z.object({
  vdiUserId: z.string().min(1).max(64).optional(),
  realmId: z.string().min(1).max(64).optional(),
  groupRef: z.string().trim().min(1).max(512).optional(),
}).strict().refine(v => (v.vdiUserId ? !v.realmId && !v.groupRef : !!v.realmId && !!v.groupRef), "either vdiUserId, or realmId with groupRef")

const realm = { select: { name: true, kind: true } } as const
/** For `entitlementView`. */
export const ENTITLED = { vdiUser: { select: { email: true, displayName: true, realm } }, realm } satisfies Prisma.VdiEntitlementInclude

export const entitlementView = (e: Prisma.VdiEntitlementGetPayload<{ include: typeof ENTITLED }> | Prisma.VdiAppEntitlementGetPayload<{ include: typeof ENTITLED }>) => ({
  id: e.id, vdiUserId: e.vdiUserId, vdiUserEmail: e.vdiUser?.email ?? null, vdiUserName: e.vdiUser?.displayName ?? null,
  realmId: e.realmId, realmName: (e.realm ?? e.vdiUser?.realm)?.name ?? null, realmKind: (e.realm ?? e.vdiUser?.realm)?.kind ?? null, groupRef: e.groupRef, createdAt: e.createdAt,
})

/** The right a body asks for, on somebody or a realm of `tenantId`. `userEmail`: for the audit. */
export async function askedRight(req: Request, tenantId: string): Promise<{ denied: Response } | { right: Right; userEmail: string | null }> {
  const parsed = bodySchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return { denied: NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 }) }
  const { vdiUserId = null, realmId = null, groupRef = null } = parsed.data
  const target = vdiUserId ? await tenantVdiUser(vdiUserId, tenantId) : null
  if (vdiUserId && !target) return { denied: vdiCode("user_not_found", 404) }
  // A realm of another tenant answers like one that does not exist.
  if (realmId && !(await prisma.vdiRealm.findFirst({ where: { id: realmId, tenantId }, select: { id: true } }))) return { denied: vdiCode("realm_not_found", 404) }
  return { right: { vdiUserId, realmId, groupRef }, userEmail: target && journalName(target) }
}

/** For the details of an audit row. */
export const rightDetails = ({ id, vdiUserId, realmId, groupRef }: Right & { id: string }) => ({ entitlementId: id, vdiUserId, realmId, groupRef })

/** Null when somebody has this very right already. */
export async function unlessEntitled<T>(create: Promise<T>): Promise<T | null> {
  try {
    return await create
  } catch (e: unknown) {
    if ((e as { code?: string } | null)?.code === "P2002") return null
    throw e
  }
}
