import type { Prisma } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

export type AccountTx = Prisma.TransactionClient

/**
 * What decides who can sign in to an account (password, second factor,
 * sessions, and its place on the provider side) is written one request at a
 * time per account. A request checks its rights well before it writes, a
 * password hash apart: `run` checks again what the write relies on, and what
 * it reads can no longer change before it commits.
 */
export async function withAccountLock<T>(userId: string, run: (tx: AccountTx) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('account'), hashtext(${userId}))`
    return run(tx)
  })
}

/** Whether the session a request came with is still open, read under the lock. */
export async function sessionStillOpen(tx: AccountTx, sid: string | null, userId: string): Promise<boolean> {
  if (!sid) return false
  const row = await tx.session.findUnique({ where: { id: sid }, select: { userId: true, revokedAt: true } })
  return !!row && row.userId === userId && row.revokedAt === null
}
