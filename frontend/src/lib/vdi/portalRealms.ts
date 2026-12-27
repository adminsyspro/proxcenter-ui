/**
 * Which portal speaks for which realm (roadmap#285). A portal asserts who its
 * users are: it is believed only for the realms attached to it. The broker
 * guard checks every signed call; what outlives the call it allowed is here.
 */
import { prisma } from "@/lib/db/prisma"

import { logVdiFailure } from "./log"
import { endVdiSession } from "./sessions"

/** In the journal of a session ended because an admin detached its realm. */
export const REALM_DETACHED = { by: "admin", cause: "realm_detached" }

export async function portalServesRealm(portalId: string, realmId: string): Promise<boolean> {
  return (await prisma.vdiPortalRealm.count({ where: { portalId, realmId } })) > 0
}

/**
 * End the open sessions a portal holds for users of a realm it no longer
 * serves. Called once the links are removed, and read from them, so a detach
 * cut short is finished by the next change. The portal hears of it at its next
 * heartbeat, refused with 403 realm_not_served, and closes the connection.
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
  }
}
