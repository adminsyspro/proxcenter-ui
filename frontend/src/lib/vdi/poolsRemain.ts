// What a VDI pool lives in (its connection, its vDC, its tenant) goes after it, never
// with it: a pool that the database deletes in a cascade leaves its desktops running,
// and, with a domain, their computers enabled in the directory of the customer. Only
// the deletion of the pool itself undoes both, and it may still be under way.
import { prisma } from "@/lib/db/prisma"

/** Names of the pools, those being deleted included. */
export async function vdiPoolNames(where: { vdcId: string } | { tenantId: string }): Promise<string[]> {
  return (await prisma.vdiPool.findMany({ where, select: { name: true }, orderBy: { name: "asc" } })).map(p => p.name)
}

/** Refuses the deletion of `what` ('vDC "Sales"', "this tenant") while VDI pools depend on it. */
export class VdiPoolsRemainError extends Error {
  constructor(what: string, readonly pools: string[]) {
    super(`Cannot delete ${what}: it still has VDI pools: ${pools.join(", ")}. Delete them first.`)
    this.name = "VdiPoolsRemainError"
  }
}
