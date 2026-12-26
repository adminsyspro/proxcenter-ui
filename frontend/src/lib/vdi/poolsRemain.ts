// What a VDI pool lives in (its connection, its vDC, its tenant) goes after it, not
// with it: a pool that the database deletes in a cascade leaves its desktops running,
// and, with a domain, their computers enabled in the directory of the customer. Only
// the deletion of the pool itself undoes both, and it may still be under way.
//
// That deletion takes a cluster that answers and a licence. An administrator who has
// lost either may give the pools up (abandonPools.ts): those they were shown, by id.
import type { Prisma } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

/** Where the pools are looked for: what is being deleted. */
export type PoolsPlace = { connectionId: string } | { vdcId: string } | { tenantId: string }

/** A pool in the way of a deletion. `domain`: its desktops have computers in a directory. */
export type VdiPoolLeft = { id: string; name: string; desktops: number; domain: boolean }

const byName = { select: { id: true, name: true, tenantId: true, domainId: true, _count: { select: { desktops: true } } }, orderBy: { name: "asc" } } satisfies Prisma.VdiPoolFindManyArgs

/** The pools there, those being deleted included. */
export async function vdiPoolsLeft(where: PoolsPlace, db: Prisma.TransactionClient = prisma): Promise<Array<VdiPoolLeft & { tenantId: string }>> {
  const pools = await db.vdiPool.findMany({ where, ...byName })
  return pools.map(p => ({ id: p.id, name: p.name, desktops: p._count.desktops, domain: p.domainId !== null, tenantId: p.tenantId }))
}

/** Refuses the deletion of `what` ('vDC "Sales"', "this tenant") while VDI pools depend on it. */
export class VdiPoolsRemainError extends Error {
  readonly pools: VdiPoolLeft[]
  constructor(what: string, pools: VdiPoolLeft[]) {
    super(`Cannot delete ${what}: it still has VDI pools: ${pools.map(p => p.name).join(", ")}. Delete them first.`)
    this.name = "VdiPoolsRemainError"
    this.pools = pools.map(({ id, name, desktops, domain }) => ({ id, name, desktops, domain }))
  }

  /** The answer of a route, a 409. */
  body(code: string) {
    return { error: this.message, code, pools: this.pools.map(p => p.name), vdiPools: this.pools }
  }
}

/** `?abandonVdiPools=<id>,<id>`: the pools the caller gives up, for the three deletions. */
export const vdiPoolsGivenUp = (req: Request): string[] => (new URL(req.url).searchParams.get("abandonVdiPools") ?? "").split(",").filter(Boolean)

/** Whether `pools` are the very ones given up. None left is no more than what was accepted. */
export function areGivenUp(pools: Array<{ id: string }>, givenUp: string[]): boolean {
  return pools.length === 0 || (pools.length === new Set(givenUp).size && pools.every(p => givenUp.includes(p.id)))
}

/** Throws a `VdiPoolsRemainError` unless the pools there are those given up; returns their names. */
export async function refuseVdiPools(what: string, where: PoolsPlace, givenUp: string[] = [], db?: Prisma.TransactionClient): Promise<string[]> {
  const pools = await vdiPoolsLeft(where, db)
  if (!areGivenUp(pools, givenUp)) throw new VdiPoolsRemainError(what, pools)
  return pools.map(p => p.name)
}
