// The session rows the admin screens read (roadmap#285): one mapping shared
// by the sessions list and the overview.
import type { Prisma } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { isProvider } from "./portalApi"
import type { VdiUser } from "./guard"

export const SESSION_ROW_INCLUDE = {
  desktop: { select: { name: true, vmid: true, pool: { select: { id: true, name: true, type: true } } } },
  vdiUser: { select: { email: true, displayName: true, realm: { select: { name: true, kind: true } } } },
} as const

type SessionWithRefs = Prisma.VdiSessionGetPayload<{ include: typeof SESSION_ROW_INCLUDE }>

/** Rows of the `VdiSessionRow` shape; a portal is provider infrastructure, its name is for the provider tenant only. */
export async function toSessionRows(rows: SessionWithRefs[], user: Pick<VdiUser, "tenantId">) {
  const portalIds = [...new Set(rows.map(s => s.portalId).filter((x): x is string => !!x))]
  const portalNames = isProvider(user as VdiUser) && portalIds.length > 0
    ? new Map((await prisma.vdiPortal.findMany({ where: { id: { in: portalIds } }, select: { id: true, name: true } })).map(p => [p.id, p.name]))
    : new Map<string, string>()

  return rows.map(s => ({
    id: s.id,
    desktopId: s.desktopId,
    desktopName: s.desktop.name,
    vmid: s.desktop.vmid,
    poolId: s.desktop.pool.id,
    poolName: s.desktop.pool.name,
    poolType: s.desktop.pool.type,
    vdiUserId: s.vdiUserId,
    vdiUserEmail: s.vdiUser.email,
    vdiUserName: s.vdiUser.displayName,
    vdiUserRealm: s.vdiUser.realm.name,
    vdiUserRealmKind: s.vdiUser.realm.kind as "ldap" | "oidc",
    portalId: s.portalId,
    portalName: (s.portalId && portalNames.get(s.portalId)) || null,
    protocol: s.protocol,
    clientIp: s.clientIp,
    startedAt: s.startedAt,
    endedAt: s.endedAt,
    closeReason: s.closeReason,
    // Opened from a portal, on a server of applications.
    apps: s.apps,
  }))
}
