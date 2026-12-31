/**
 * Persistent assignment (roadmap#285): an entitled VdiUser gets a ready desktop
 * of the pool at the first connection and keeps it.
 *
 * Two users racing for the last ready desktop: the claim is a conditional
 * update (still ready, still unassigned), only one of them matches. The same
 * user connecting twice at once (double click, two tabs): a transaction
 * advisory lock on (user, pool) serialises the two calls, the second one finds
 * the desktop the first one took.
 *
 * Only a desktop prepared before its first user can be opened over RDP: no other
 * one is handed out.
 */
import type { Prisma, VdiDesktop, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { entitledPools } from "./entitlements"
import type { VdiPrincipal } from "./principal"
import { offersRdp } from "./rdpSteps"

/** States in which a desktop still belongs to its user. */
export const HELD_STATES = ["assigned", "in_use"]

export type AssignResult =
  /**
   * fresh: this call handed the desktop out (the caller journals the assignment).
   * At run time `desktop` is the whole row, its Windows account included: never answer, log or audit it whole.
   */
  | { ok: true; fresh: boolean; desktop: { id: string; poolId: string; vmid: number; node: string; name: string; state: string; rdpCertFingerprint: string | null; prepStep: string | null; machineSid: string | null; closingAt: Date | null; signedOutAt: Date | null } }
  | { ok: false; reason: "not_entitled" | "none_available" | "desktop_unavailable" | "desktop_not_prepared" }

/**
 * What a desktop no account was ever made in has. The password comes first with
 * an automatic account, and the SID with one of a domain.
 */
const NO_ACCOUNT = { windowsPasswordEnc: null, windowsAccount: null, windowsAccountSid: null } satisfies Prisma.VdiDesktopWhereInput

/** Not NO_ACCOUNT, of a row already read. */
export const hadAccount = (d: Pick<VdiDesktop, keyof typeof NO_ACCOUNT>) =>
  (Object.keys(NO_ACCOUNT) as Array<keyof typeof NO_ACCOUNT>).some(column => d[column] !== null)

/**
 * A desktop nobody has. One that ever carried the account of somebody is not
 * free, whatever its state says: it holds their files.
 */
export const FREE = { state: "ready", assignedVdiUserId: null, ...NO_ACCOUNT } satisfies Prisma.VdiDesktopWhereInput

export const PREPARED = { rdpCertFingerprint: { not: null }, prepStep: null } satisfies Prisma.VdiDesktopWhereInput

/** PREPARED, of a row already read. */
export const isPrepared = (d: Pick<VdiDesktop, "rdpCertFingerprint" | "prepStep">) => d.rdpCertFingerprint !== null && d.prepStep === null

/** Can its user open `d`? Not in a pool made before RDP, nor when it was not prepared. */
export const canOpen = (pool: Pick<VdiPool, "protocols">, d: Parameters<typeof isPrepared>[0]) => offersRdp(pool) && isPrepared(d)

export async function assignDesktop(p: VdiPrincipal, poolId: string): Promise<AssignResult> {
  if (!(await entitledPools(p)).some(pool => pool.id === poolId)) return { ok: false, reason: "not_entitled" }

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
    const free = { ...FREE, poolId }
    const ready = await tx.vdiDesktop.findMany({
      where: { ...free, ...PREPARED },
      orderBy: [{ createdAt: "asc" }, { vmid: "asc" }],
      select: { id: true, templateVmid: true },
    })
    // Of the version the pool has now, when there is one.
    const { templateVmid } = await tx.vdiPool.findUniqueOrThrow({ where: { id: poolId }, select: { templateVmid: true } })
    const start = Math.floor(Math.random() * ready.length)
    const tried = [...ready.slice(start), ...ready.slice(0, start)].sort((a, b) => Number(b.templateVmid === templateVmid) - Number(a.templateVmid === templateVmid))
    for (const { id } of tried) {
      const { count } = await tx.vdiDesktop.updateMany({
        where: { id, ...free, ...PREPARED },
        data: { state: "assigned", assignedVdiUserId: p.vdiUserId },
      })
      if (count === 1) return { ok: true, fresh: true, desktop: await tx.vdiDesktop.findUniqueOrThrow({ where: { id } }) }
    }

    // Free ones, but none RDP can open: an admin resets them to have them prepared.
    if ((await tx.vdiDesktop.count({ where: free })) > 0) return { ok: false, reason: "desktop_not_prepared" }
    return { ok: false, reason: "none_available" }
  })
}

/** The desktop `desktopId` if it is assigned to the principal, else null. Never a server of applications, whatever its row says. */
export async function ensureDesktopAccess(p: VdiPrincipal, desktopId: string) {
  return prisma.vdiDesktop.findFirst({
    where: { id: desktopId, assignedVdiUserId: p.vdiUserId, state: { in: HELD_STATES }, pool: { tenantId: p.tenantId, type: "persistent" } },
    include: { pool: true },
  })
}
