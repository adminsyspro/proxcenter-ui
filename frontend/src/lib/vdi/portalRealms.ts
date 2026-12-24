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

export async function portalServesRealm(portalId: string, realmId: string): Promise<boolean> {
  return (await prisma.vdiPortalRealm.count({ where: { portalId, realmId } })) > 0
}

/**
 * May the console ticket of this VDI session still be traded for the PVE
 * credentials? ws-proxy also answers on ProxCenter's own port, where neither
 * the broker listener nor its ownership check stands in front of it.
 */
export async function vdiTicketStands(vdiSessionId: string): Promise<boolean> {
  const session = await prisma.vdiSession.findFirst({
    where: { id: vdiSessionId, endedAt: null },
    select: { portalId: true, vdiUser: { select: { realmId: true } } },
  })
  return !!session?.portalId && portalServesRealm(session.portalId, session.vdiUser.realmId)
}

/**
 * End the open sessions a portal holds for users of a realm it no longer
 * serves, and close their consoles. Called once the links are removed, and
 * read from them, so a detach cut short is finished by the next change. An SSH
 * session has no stream here: the portal drops it at its next heartbeat.
 */
export async function endUnservedSessions(portalId: string): Promise<void> {
  const sessions = await prisma.vdiSession.findMany({
    where: { portalId, endedAt: null, vdiUser: { realm: { portals: { none: { portalId } } } } },
    select: { id: true },
    orderBy: { startedAt: "asc" },
  })
  for (const { id } of sessions) {
    try {
      await endVdiSession(id, "disconnected")
    } catch (e) {
      logVdiFailure(`session ${id} of a detached realm not ended`, e)
    }
    // Whatever became of the row, the console closes.
    closeVdiStreams(id, "disconnected")
  }
}
