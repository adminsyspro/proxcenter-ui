/**
 * Giving up on the computers of desktops whose VM is gone, when their domain will
 * never remove them (roadmap#285): a customer who left, a directory taken down.
 * Without it such desktops hold their pool for ever, and the domain with its password.
 *
 * An administrator decides it. The computer stays in the directory, enabled, and the
 * journal is the only place left that knows it: so each one is named there, with its
 * GUID and the VM it had, in the transaction that lets its desktop go: no other row
 * says that this VM is gone. Nothing of the directory itself is written there: a
 * tenant reads it.
 */
import type { VdiPool } from "@prisma/client"

import { audit } from "@/lib/audit"

import { withPlaces } from "./appPlaces"
import { ofServer } from "./appsPool"
import { STUCK } from "./stuck"

/**
 * Forgets those of `ids` that are still stuck, and returns them. A removal that has
 * begun has cleared the error of its desktop first (`leaveDomain`): it is not stuck
 * any more, and only one of the two writes the row and the journal.
 */
export async function forgetComputers(pool: VdiPool, ids: string[]): Promise<string[]> {
  // Its accounts go with a server of applications (appPlaces.ts).
  return withPlaces(pool.id, async tx => {
    const rows = await tx.vdiDesktop.findMany({ where: { ...STUCK, poolId: pool.id, id: { in: ids } }, orderBy: { name: "asc" } })
    const forgotten: string[] = []
    for (const d of rows) {
      const { count } = await tx.vdiDesktop.deleteMany({ where: { ...STUCK, id: d.id } })
      if (count === 0) continue
      await audit({
        action: "vdi.desktop.domain_leave", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name, tenantId: pool.tenantId,
        status: "warning", errorMessage: "ad_forgotten", details: { poolId: pool.id, vmid: d.vmid, node: d.node, vmGone: true, domainId: pool.domainId, objectGuid: d.adObjectGuid, ...ofServer(pool) },
      }, tx)
      forgotten.push(d.id)
    }
    return forgotten
  })
}
