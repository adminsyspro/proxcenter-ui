// The detail of one VDI session for the admin side panel (roadmap#285): the
// session, its desktop and user, where it came from, and its timeline from the
// audit journal. Tenant scoped like the sessions list; no Proxmox call (the
// power comes from the inventory cache).
import { prisma } from "@/lib/db/prisma"

import { isProvider } from "./portalApi"
import type { VdiUser } from "./guard"
import { readGuests } from "./reconcilerRuntime"
import { SESSION_ROW_INCLUDE, toSessionRows } from "./sessionRows"
import { browserLabel } from "./userAgent"

const TIMELINE_LIMIT = 50
/** The end of a session is journaled just after it is stamped. */
const WINDOW_SLACK_MS = 5_000

const LABELS: Record<string, string> = {
  "vdi.session.start": "Session opened",
  "vdi.session.end": "Session ended",
  "vdi.session.disconnect": "Disconnected",
  "vdi.app.launch": "Application opened",
  "vdi.session.credentials": "Windows account given to the portal",
  "vdi.desktop.assign": "Desktop assigned",
  "vdi.desktop.unassign": "Desktop released",
  "vdi.desktop.retry": "Desktop rebuild requested",
  "vdi.desktop.delete": "Desktop deleted",
  "vdi.desktop.address_refused": "Desktop address refused",
  "vdi.desktop.certificate_accept": "Desktop certificate accepted",
  "vdi.desktop.domain_join": "Desktop joined to the domain",
  "vdi.desktop.domain_leave": "Desktop removed from the domain",
  "vdi.desktop.account": "Windows account of the desktop changed",
}

export type SessionTimelineEvent = { at: string; action: string; label: string }

export async function loadSessionDetail(user: VdiUser, sessionId: string) {
  const session = await prisma.vdiSession.findFirst({
    where: { id: sessionId, desktop: { pool: { tenantId: user.tenantId } } },
    include: { ...SESSION_ROW_INCLUDE, desktop: { select: { id: true, name: true, vmid: true, node: true, pool: { select: { id: true, name: true, type: true, connectionId: true } } } } },
  })
  if (!session) return null

  const [row] = await toSessionRows([session as never], user)
  // The node recorded on the desktop is only refreshed at connect: the inventory cache knows where it runs now.
  const guest = (await readGuests(session.desktop.pool.connectionId).catch(() => null))?.get(session.desktop.vmid)
  const portal = isProvider(user) && session.portalId
    ? await prisma.vdiPortal.findUnique({ where: { id: session.portalId }, select: { name: true, lastVersion: true } })
    : null

  const scope = { tenantId: user.tenantId, OR: [{ action: { startsWith: "vdi.session." } }, { action: { startsWith: "vdi.desktop." } }, { action: "vdi.app.launch" }] }
  const select = { action: true, timestamp: true, ipAddress: true, userAgent: true } as const
  let events = await prisma.auditLog.findMany({
    where: { AND: [scope, { details: { path: ["sessionId"], equals: session.id } }] },
    orderBy: { timestamp: "asc" }, take: TIMELINE_LIMIT, select,
  })
  if (events.length === 0) {
    events = await prisma.auditLog.findMany({
      where: {
        AND: [scope, {
          resourceId: session.desktopId,
          details: { path: ["vdiUserId"], equals: session.vdiUserId },
          timestamp: { gte: session.startedAt, lte: new Date((session.endedAt ?? new Date()).getTime() + WINDOW_SLACK_MS) },
        }],
      },
      orderBy: { timestamp: "asc" }, take: TIMELINE_LIMIT, select,
    })
  }

  const opening = events.find(e => e.action === "vdi.session.start")
  const userAgent = opening?.userAgent ?? null
  return {
    session: {
      ...row,
      lastSeenAt: session.lastSeenAt,
      closeReason: session.closeReason,
      durationSeconds: Math.max(0, Math.round(((session.endedAt ?? new Date()).getTime() - session.startedAt.getTime()) / 1000)),
    },
    desktop: {
      id: session.desktop.id, name: session.desktop.name, vmid: session.desktop.vmid, node: guest?.node ?? session.desktop.node,
      poolId: session.desktop.pool.id, poolName: session.desktop.pool.name, power: guest?.status ?? "unknown",
    },
    user: { email: session.vdiUser.email, displayName: session.vdiUser.displayName, realmName: session.vdiUser.realm.name, realmKind: session.vdiUser.realm.kind as "ldap" | "oidc" },
    portal: portal ? { name: portal.name, version: portal.lastVersion } : null,
    client: { ip: session.clientIp ?? opening?.ipAddress ?? null, userAgent, browser: browserLabel(userAgent) },
    timeline: events.map((e): SessionTimelineEvent => ({ at: e.timestamp.toISOString(), action: e.action, label: LABELS[e.action] ?? e.action })),
  }
}
