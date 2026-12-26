/**
 * Giving up on the computers of desktops whose VM is gone, when their domain will
 * never remove them (roadmap#285): a customer who left, a directory taken down.
 * Without it such desktops hold their pool for ever, and the domain with its password.
 *
 * An administrator decides it. The computer stays in the directory, enabled, and the
 * journal is the only place left that knows it: so each one is named there, with its
 * GUID, in the transaction that lets its desktop go. Nothing of the directory itself
 * is written there: a tenant reads it.
 */
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { audit } from "@/lib/audit"
import { prisma } from "@/lib/db/prisma"

import { WAITS_FOR_DIRECTORY } from "./domainJoin"

/** The desktops whose VM is gone and whose computer could not be removed at the last try. */
const STUCK = { state: "deleting", error: { in: WAITS_FOR_DIRECTORY } } satisfies Prisma.VdiDesktopWhereInput

export const isStuck = (d: Pick<VdiDesktop, "state" | "error">) => d.state === STUCK.state && WAITS_FOR_DIRECTORY.includes(d.error ?? "")

/**
 * Forgets those of `ids` that are still stuck, and returns them. A removal that has
 * begun has cleared the error of its desktop first (`leaveDomain`): it is not stuck
 * any more, and only one of the two writes the row and the journal.
 */
export async function forgetComputers(pool: VdiPool, ids: string[]): Promise<string[]> {
  return prisma.$transaction(async tx => {
    const rows = await tx.vdiDesktop.findMany({ where: { ...STUCK, poolId: pool.id, id: { in: ids } }, orderBy: { name: "asc" } })
    const forgotten: string[] = []
    for (const d of rows) {
      const { count } = await tx.vdiDesktop.deleteMany({ where: { ...STUCK, id: d.id } })
      if (count === 0) continue
      await audit({
        action: "vdi.desktop.domain_leave", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name, tenantId: pool.tenantId,
        status: "warning", errorMessage: "ad_forgotten", details: { poolId: pool.id, vmid: d.vmid, domainId: pool.domainId, objectGuid: d.adObjectGuid },
      }, tx)
      forgotten.push(d.id)
    }
    return forgotten
  })
}
