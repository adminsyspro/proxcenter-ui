/**
 * VDI sessions (roadmap#285): one row per connection of a portal to a desktop.
 *
 * Opened by the connect route, kept alive by the heartbeat of the portal that
 * relays the connection, ended by that portal when it closes. A portal that dies
 * stops its heartbeat: the reconciler then closes the session as lost
 * (lib/vdi/reconciler.ts). Every start and end is journaled: who was on which
 * desktop, from where, for how long.
 *
 * One console per desktop (lot 1a): a new connect ends the other open sessions of
 * the desktop as `replaced`, a "Disconnect" as `disconnected`, a sign-out as
 * `logged_off`. Only the row is ended here: the portal learns it at its next
 * heartbeat, and closes the connection.
 *
 * The journal names the portal user (VdiUser) as the actor: with the broker
 * call that asked for it (`actor`), its ip/ua claims; without one (an admin's
 * "Disconnect", a detached realm), the address the session was opened from.
 */
import type { VdiUser } from "@prisma/client"

import { audit } from "@/lib/audit"
import type { AuditAction } from "@/lib/audit"
import { prisma } from "@/lib/db/prisma"

import { auditVdiPortal } from "./broker/audit"
import { logVdiFailure } from "./log"
import type { BrokerCall } from "./broker/guard"
import { endSessionRow, openSessionRow } from "./sessionState"

export const VDI_SESSION_CLOSE_REASONS = ["closed", "upstream_error", "lost", "disconnected", "replaced", "logged_off", "exit", "auth_failed", "unreachable", "logout", "shutdown"] as const
export type VdiSessionCloseReason = (typeof VDI_SESSION_CLOSE_REASONS)[number]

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
  /** More details for the audit row of the start. */
  details: Record<string, string> = {},
) {
  const session = await openSessionRow({
    id: crypto.randomUUID(), desktopId: input.desktopId, vdiUserId: input.vdiUserId, portalId: input.portalId, protocol: input.protocol, clientIp: input.clientIp ?? null,
  })
  await journal({
    action: "vdi.session.start", resourceId: input.desktopId, resourceName: session.desktop.name, tenantId: session.desktop.pool.tenantId,
    details: { ...details, sessionId: session.id, poolId: session.desktop.pool.id, vmid: session.desktop.vmid, protocol: input.protocol, clientIp: input.clientIp ?? null },
  }, session, actor)
  return session
}

/** End session `id`; false when it was already ended or unknown. `cause` adds to the journal who or what ended it. */
export async function endVdiSession(id: string, reason: VdiSessionCloseReason, actor?: VdiSessionActor, cause: Record<string, string> = {}): Promise<boolean> {
  const now = new Date()
  if (!(await endSessionRow(id, reason, now))) return false

  const s = await prisma.vdiSession.findUnique({ where: { id }, include: { desktop: { include: { pool: { select: { id: true, tenantId: true } } } } } })
  if (!s) return true
  await journal({
    action: "vdi.session.end", resourceId: s.desktopId, resourceName: s.desktop.name, tenantId: s.desktop.pool.tenantId,
    details: { ...cause, sessionId: id, poolId: s.desktop.pool.id, protocol: s.protocol, reason, seconds: Math.round((now.getTime() - s.startedAt.getTime()) / 1000) },
  }, s, actor)
  return true
}
