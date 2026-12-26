/**
 * Giving up VDI pools with what they live in (roadmap#285): a connection, a vDC or a
 * tenant whose administrator deletes it although ProxCenter cannot take the desktops
 * away first, because the cluster is gone or the licence has lapsed.
 *
 * Nothing is asked of Proxmox nor of a directory: the VMs stay, and so do the computers
 * of a domain, enabled. The journal is the only place left that knows them, so each
 * desktop is named there in the transaction that lets it go.
 */
import { Prisma } from "@prisma/client"

import { databaseSchema } from "@/lib/db/prisma"

import { refuseVdiPools, type PoolsPlace } from "./poolsRemain"
import { closeVdiStreams } from "./streams"
import { isStuck } from "./stuck"

/** The time a transaction has to name some thousand desktops. */
export const ABANDON_TX = { timeout: 60_000 }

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

  const desktops = await tx.vdiDesktop.findMany({
    where: { poolId: { in: givenUp }, pool: where },
    include: { pool: { select: { name: true, tenantId: true, domainId: true } }, sessions: { where: { endedAt: null }, select: { id: true } } },
    orderBy: { name: "asc" },
  })
  const { audit } = await import("@/lib/audit")
  for (const d of desktops) {
    const { name: pool, tenantId, domainId } = d.pool
    const vmGone = isStuck(d)
    await audit({
      action: "vdi.desktop.abandon", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name, tenantId: journalIn ?? tenantId,
      status: "warning", errorMessage: vmGone ? "ad_forgotten" : d.adObjectGuid ? "vm_and_computer_left" : "vm_left",
      details: {
        poolId: d.poolId, pool, vmid: d.vmid, node: d.node,
        ...(vmGone && { vmGone }),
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
