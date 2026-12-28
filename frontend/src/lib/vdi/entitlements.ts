/**
 * Pools a desktop user may get a desktop from (roadmap#285): enabled pools of
 * the principal's tenant with an entitlement naming its VdiUser, or one of the
 * IdP groups the portal sent at its last sign-in (the principal's groups) of
 * the realm the entitlement is bound to: a same-named group of another realm
 * gives nothing. Group names are compared without case
 * (LDAP DNs are case-insensitive, OIDC group claims are matched the same way).
 */
import { prisma } from "@/lib/db/prisma"

import type { VdiPrincipal } from "./principal"

/** Of one user, or of a group of one realm. */
export type Right = { vdiUserId: string | null; realmId: string | null; groupRef: string | null }

const fold = (group: string) => group.trim().toLowerCase()

/** Does this right, on a pool or on an application, name the principal? */
export function names({ vdiUserId, realmId, groupRef }: Right, p: VdiPrincipal): boolean {
  if (vdiUserId === p.vdiUserId) return true
  if (groupRef === null || realmId !== p.realmId) return false
  const group = fold(groupRef)
  return p.groups.some(g => fold(g) === group)
}

export async function entitledPools(p: VdiPrincipal) {
  const pools = await prisma.vdiPool.findMany({
    // Never a pool of applications: its servers are shared, none is anybody's.
    where: { tenantId: p.tenantId, enabled: true, type: "persistent" },
    include: { entitlements: { select: { vdiUserId: true, realmId: true, groupRef: true } } },
    orderBy: { name: "asc" },
  })

  return pools
    .filter(pool => pool.entitlements.some(e => names(e, p)))
    .map(({ entitlements: _e, ...pool }) => pool)
}
