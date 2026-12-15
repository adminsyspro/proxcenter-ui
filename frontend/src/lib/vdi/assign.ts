/**
 * Persistent assignment (roadmap#285): an entitled VdiUser gets a ready desktop
 * of the pool at the first connection and keeps it.
 *
 * Two users racing for the last ready desktop: the claim is a conditional
 * update (still ready, still unassigned), only one of them matches. The same
 * user connecting twice at once (double click, two tabs): a transaction
 * advisory lock on (user, pool) serialises the two calls, the second one finds
 * the desktop the first one took.
 */
import { prisma } from "@/lib/db/prisma"

import { entitledPools } from "./entitlements"
import type { VdiPrincipal } from "./principal"

/** States in which a desktop still belongs to its user. */
const HELD_STATES = ["assigned", "in_use"]

export type AssignResult =
  /**
   * fresh: this call handed the desktop out (the caller journals the
   * assignment). sshHostKey is the pinned SSH host key fingerprint, if any.
   */
  | { ok: true; fresh: boolean; desktop: { id: string; poolId: string; vmid: number; node: string; name: string; state: string; sshHostKey: string | null } }
  | { ok: false; reason: "not_entitled" | "none_available" | "desktop_unavailable" }

export async function assignDesktop(p: VdiPrincipal, poolId: string): Promise<AssignResult> {
  if (!(await entitledPools(p)).some(p => p.id === poolId)) return { ok: false, reason: "not_entitled" }

  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vdi-assign:${p.vdiUserId}:${poolId}`}))`

    const held = await tx.vdiDesktop.findFirst({ where: { poolId, assignedVdiUserId: p.vdiUserId, state: { in: HELD_STATES } } })
    if (held) return { ok: true, fresh: false, desktop: held }
    // The user's desktop is in error (its VM missing, a failed rebuild): a
    // fresh one would hide it; the admin decides.
    if (await tx.vdiDesktop.findFirst({ where: { poolId, assignedVdiUserId: p.vdiUserId, state: "error" }, select: { id: true } })) {
      return { ok: false, reason: "desktop_unavailable" }
    }

    // Every ready desktop is a candidate, tried from a random starting point:
    // users connecting at once mostly claim different desktops instead of
    // all queueing on the oldest ones, and a user who loses a claim tries
    // the next desktop, so nobody hears none_available while one is free.
    const ready = await tx.vdiDesktop.findMany({
      where: { poolId, state: "ready", assignedVdiUserId: null },
      orderBy: [{ createdAt: "asc" }, { vmid: "asc" }],
      select: { id: true },
    })
    const start = Math.floor(Math.random() * ready.length)
    for (let i = 0; i < ready.length; i++) {
      const { id } = ready[(start + i) % ready.length]
      const { count } = await tx.vdiDesktop.updateMany({
        where: { id, state: "ready", assignedVdiUserId: null },
        data: { state: "assigned", assignedVdiUserId: p.vdiUserId },
      })
      if (count === 1) return { ok: true, fresh: true, desktop: await tx.vdiDesktop.findUniqueOrThrow({ where: { id } }) }
    }

    return { ok: false, reason: "none_available" }
  })
}

/** The desktop `desktopId` if it is assigned to the principal, else null. */
export async function ensureDesktopAccess(p: VdiPrincipal, desktopId: string) {
  return prisma.vdiDesktop.findFirst({
    where: { id: desktopId, assignedVdiUserId: p.vdiUserId, state: { in: HELD_STATES }, pool: { tenantId: p.tenantId } },
    include: { pool: true },
  })
}
