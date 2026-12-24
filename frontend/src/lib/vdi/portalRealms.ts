/**
 * Which portal speaks for which realm (roadmap#285). A portal asserts who its
 * users are: it is believed only for the realms attached to it. The broker
 * guard checks every signed call; what does not go through the guard, or
 * outlives the call it allowed, is here.
 */
import { prisma } from "@/lib/db/prisma"

import { logVdiFailure } from "./log"
import { endVdiSession } from "./sessions"
import { closeVdiStreams } from "./streams"

/** In the journal of a session ended because an admin detached its realm. */
export const REALM_DETACHED = { by: "admin", cause: "realm_detached" }

export async function portalServesRealm(portalId: string, realmId: string): Promise<boolean> {
  return (await prisma.vdiPortalRealm.count({ where: { portalId, realmId } })) > 0
}

/**
 * May the console ticket of this VDI session still be traded for the PVE
 * credentials? As console-owner: the session is open, its user and realm are
 * enabled, and so is its portal, which still serves the realm. ws-proxy also answers on ProxCenter's own port, where neither
 * the broker listener nor its ownership check stands in front of it.
 */
export async function vdiTicketStands(vdiSessionId: string): Promise<boolean> {
  const session = await prisma.vdiSession.findFirst({
    where: { id: vdiSessionId, endedAt: null },
    select: { portalId: true, vdiUserId: true },
  })
  if (!session?.portalId) return false
  const { portalId, vdiUserId } = session
  return (await prisma.vdiUser.count({
    where: { id: vdiUserId, disabled: false, realm: { enabled: true, portals: { some: { portalId, portal: { enabled: true } } } } },
  })) > 0
}

/**
 * End the open sessions a portal holds for users of a realm it no longer
 * serves, and close their consoles. Called once the links are removed, and
 * read from them, so a detach cut short is finished by the next change. An SSH
 * session has no stream here: its next heartbeat is refused with 403
 * realm_not_served, and only a portal of a version that knows this code closes
 * the connection then.
 */
export async function endUnservedSessions(portalId: string): Promise<void> {
  const sessions = await prisma.vdiSession.findMany({
    where: { portalId, endedAt: null, vdiUser: { realm: { portals: { none: { portalId } } } } },
    select: { id: true },
    orderBy: { startedAt: "asc" },
  })
  for (const { id } of sessions) {
    try {
      await endVdiSession(id, "disconnected", undefined, REALM_DETACHED)
    } catch (e) {
      logVdiFailure(`session ${id} of a detached realm not ended`, e)
    }
    // Whatever became of the row, the console closes.
    closeVdiStreams(id, "disconnected")
  }
}
