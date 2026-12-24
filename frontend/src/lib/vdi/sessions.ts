/**
 * VDI sessions (roadmap#285): one row per console stream on a desktop.
 *
 * Opened by the connect route, kept alive by the heartbeat ws-proxy sends for
 * the streams it holds, ended by ws-proxy when the last socket of the stream
 * closes. A replica that dies stops its heartbeat: the reconciler then closes
 * the session as lost (lib/vdi/reconciler.ts). Every start and end is
 * journaled: who was on which desktop, from where, for how long.
 *
 * One console per desktop (lot 1a): a new connect ends the other open
 * sessions of the desktop as `replaced`, the portal's "Disconnect" as
 * `disconnected`; the broker then closes their streams (lib/vdi/streams).
 *
 * The journal names the portal user (VdiUser) as the actor: with the broker
 * call that asked for it (`actor`), its ip/ua claims; without one (ws-proxy
 * reporting the end of a stream), the address the session was opened from.
 */
import type { VdiUser } from "@prisma/client"

import { audit } from "@/lib/audit"
import type { AuditAction } from "@/lib/audit"
import { prisma } from "@/lib/db/prisma"

import { auditVdiPortal } from "./broker/audit"
import { logVdiFailure } from "./log"
import type { BrokerCall } from "./broker/guard"

export const VDI_SESSION_CLOSE_REASONS = ["closed", "upstream_error", "lost", "disconnected", "replaced", "logged_off", "exit", "auth_failed", "unreachable", "host_key_changed", "logout", "shutdown"] as const
export type VdiSessionCloseReason = (typeof VDI_SESSION_CLOSE_REASONS)[number]

/** The protocols a portal relays itself, and reports the heartbeat and end of. */
export const RELAYED_PROTOCOLS = ["ssh", "rdp"] as const

/** The broker call that starts or ends a session, and its VdiUser. */
export type VdiSessionActor = { call: BrokerCall; vdiUser: VdiUser }

type SessionAuditEntry = { action: AuditAction; resourceId: string; resourceName: string; tenantId: string; details: Record<string, unknown> }
type SessionRow = { vdiUserId: string; portalId: string | null; clientIp: string | null }

/** One journal row, as the portal user when there is one (never throws). */
async function journal(entry: SessionAuditEntry, session: SessionRow, actor?: VdiSessionActor): Promise<void> {
  const { tenantId, ...rest } = entry
  const portalEntry = { ...rest, resourceType: "vdi_desktop" }
  try {
    if (actor) return await auditVdiPortal(portalEntry, actor.call, actor.vdiUser)
    const vdiUser = session.portalId ? await prisma.vdiUser.findUnique({ where: { id: session.vdiUserId } }) : null
    if (session.portalId && vdiUser) {
      return await auditVdiPortal(portalEntry, { portalId: session.portalId, ip: session.clientIp ?? "", ua: "", usr: null }, vdiUser)
    }
    await audit({ ...portalEntry, category: "vdi", tenantId, details: { ...entry.details, vdiUserId: session.vdiUserId, portalId: session.portalId } })
  } catch (e) {
    // The journal never fails a session change, but a lost row is logged.
    logVdiFailure(`audit ${entry.action} of desktop ${entry.resourceId} not written`, e)
  }
}

export async function startVdiSession(
  input: { desktopId: string; vdiUserId: string; portalId: string | null; protocol: string; clientIp?: string | null },
  actor?: VdiSessionActor,
) {
  const session = await prisma.vdiSession.create({
    data: { id: crypto.randomUUID(), desktopId: input.desktopId, vdiUserId: input.vdiUserId, portalId: input.portalId, protocol: input.protocol, clientIp: input.clientIp ?? null },
    include: { desktop: { include: { pool: { select: { id: true, tenantId: true } } } } },
  })
  await prisma.vdiDesktop.updateMany({ where: { id: input.desktopId, state: "assigned" }, data: { state: "in_use" } })
  await journal({
    action: "vdi.session.start", resourceId: input.desktopId, resourceName: session.desktop.name, tenantId: session.desktop.pool.tenantId,
    details: { sessionId: session.id, poolId: session.desktop.pool.id, vmid: session.desktop.vmid, protocol: input.protocol, clientIp: input.clientIp ?? null },
  }, session, actor)
  return session
}

/** Mark the open sessions of `ids` alive. Returns how many were. */
export async function heartbeatVdiSessions(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0
  const { count } = await prisma.vdiSession.updateMany({ where: { id: { in: ids }, endedAt: null }, data: { lastSeenAt: new Date() } })
  return count
}

/**
 * Which of `ids` are ended already, and why: ws-proxy closes their streams,
 * in 4409 for a takeover (replaced, disconnected), 4410 for a Windows
 * sign-out (logged_off), else in 1012.
 */
export async function endedVdiSessions(ids: string[]): Promise<Array<{ id: string; reason: string }>> {
  if (ids.length === 0) return []
  const rows = await prisma.vdiSession.findMany({ where: { id: { in: ids }, endedAt: { not: null } }, select: { id: true, closeReason: true } })
  return rows.map(r => ({ id: r.id, reason: r.closeReason ?? "closed" }))
}

/** End session `id`; false when it was already ended or unknown. `cause` adds to the journal who or what ended it. */
export async function endVdiSession(id: string, reason: VdiSessionCloseReason, actor?: VdiSessionActor, cause: Record<string, string> = {}): Promise<boolean> {
  const now = new Date()
  const { count } = await prisma.vdiSession.updateMany({ where: { id, endedAt: null }, data: { endedAt: now, closeReason: reason } })
  if (count === 0) return false

  const s = await prisma.vdiSession.findUnique({ where: { id }, include: { desktop: { include: { pool: { select: { id: true, tenantId: true } } } } } })
  if (!s) return true
  if ((await prisma.vdiSession.count({ where: { desktopId: s.desktopId, endedAt: null } })) === 0) {
    await prisma.vdiDesktop.updateMany({ where: { id: s.desktopId, state: "in_use" }, data: { state: "assigned", lastSessionEndAt: now } })
  }
  await journal({
    action: "vdi.session.end", resourceId: s.desktopId, resourceName: s.desktop.name, tenantId: s.desktop.pool.tenantId,
    details: { ...cause, sessionId: id, poolId: s.desktop.pool.id, protocol: s.protocol, reason, seconds: Math.round((now.getTime() - s.startedAt.getTime()) / 1000) },
  }, s, actor)
  return true
}
