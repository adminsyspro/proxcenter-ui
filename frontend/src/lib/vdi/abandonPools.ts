/**
 * Giving up VDI pools with what they live in (roadmap#285): a connection, a vDC or a
 * tenant whose administrator deletes it although ProxCenter cannot take the desktops
 * away first, because the cluster is gone or the licence has lapsed.
 *
 * Nothing is asked of Proxmox nor of a directory: the VMs stay, and so do the computers
 * of a domain, enabled. The journal is the only place left that knows them, so each
 * desktop is named there in the transaction that lets it go.
 */
import { Prisma, type VdiDesktop } from "@prisma/client"

import { databaseSchema } from "@/lib/db/prisma"

import { refuseVdiPools, type PoolsPlace } from "./poolsRemain"
import { closeVdiStreams } from "./streams"
import { isStuck } from "./stuck"

/** The time a transaction has to name some thousand desktops. */
export const ABANDON_TX = { timeout: 60_000 }

/** What stays behind. The controller is on record before a computer is asked for, its GUID only after: in between nobody knows. */
function leftBehind(d: VdiDesktop): string {
  if (isStuck(d)) return "ad_forgotten"
  if (d.adObjectGuid) return "vm_and_computer_left"
  return d.adController ? "vm_left_computer_unsure" : "vm_left"
}

/**
 * Deletes the pools `givenUp` in the transaction of the deletion of `what`, or throws a
 * `VdiPoolsRemainError` when they are no longer those there. `journalIn`: the tenant
 * that keeps the rows, when that of the pools goes. Returns the sessions that were
 * open, for `closeConsoles` once the transaction is through.
 */
export async function abandonVdiPools(tx: Prisma.TransactionClient, what: string, where: PoolsPlace, givenUp: string[], journalIn?: string): Promise<string[]> {
  if (givenUp.length === 0) return []
  // No desktop comes from here on, the reconciler may be at work. As in poolDomain.ts: FOR UPDATE, and raw.
  await tx.$queryRaw`SELECT 1 AS locked FROM ${Prisma.raw(`"${databaseSchema}"."vdi_pools"`)} WHERE id = ANY(${givenUp}) FOR UPDATE`
  await refuseVdiPools(what, where, givenUp, tx)
  // The sessions before their desktops, as the end of a session takes them (sessionState.ts): the other way round is a deadlock.
  await tx.$queryRaw`
    SELECT 1 AS locked FROM ${Prisma.raw(`"${databaseSchema}"."vdi_sessions"`)}
    WHERE ended_at IS NULL AND desktop_id IN (SELECT id FROM ${Prisma.raw(`"${databaseSchema}"."vdi_desktops"`)} WHERE pool_id = ANY(${givenUp})) FOR UPDATE`
  // Nor does one start to join its domain once it is named without a computer.
  await tx.$queryRaw`SELECT 1 AS locked FROM ${Prisma.raw(`"${databaseSchema}"."vdi_desktops"`)} WHERE pool_id = ANY(${givenUp}) FOR UPDATE`

  const desktops = await tx.vdiDesktop.findMany({
    where: { poolId: { in: givenUp }, pool: where },
    include: { pool: { select: { name: true, tenantId: true, domainId: true } }, sessions: { where: { endedAt: null }, select: { id: true } } },
    orderBy: { name: "asc" },
  })
  const { audit } = await import("@/lib/audit")
  for (const d of desktops) {
    const { name: pool, tenantId, domainId } = d.pool
    await audit({
      action: "vdi.desktop.abandon", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name, tenantId: journalIn ?? tenantId,
      status: "warning", errorMessage: leftBehind(d),
      details: {
        poolId: d.poolId, pool, vmid: d.vmid, node: d.node,
        ...(isStuck(d) && { vmGone: true }),
        ...(domainId && { domainId, objectGuid: d.adObjectGuid }),
        ...(journalIn && { tenantId }),
        ...(d.sessions.length > 0 && { endedSessions: d.sessions.map(s => s.id) }),
      },
    }, tx)
  }
  await tx.vdiPool.deleteMany({ where: { ...where, id: { in: givenUp } } })
  return desktops.flatMap(d => d.sessions.map(s => s.id))
}

/**
 * Closes the consoles ProxCenter holds for sessions that are gone. Those of another
 * replica close at their next heartbeat, and so does an RDP session, which its portal
 * relays: the session is unknown by then (sessions.ts, the heartbeat of the broker).
 */
export function closeConsoles(sessions: string[]): void {
  for (const id of sessions) closeVdiStreams(id, "disconnected")
}
