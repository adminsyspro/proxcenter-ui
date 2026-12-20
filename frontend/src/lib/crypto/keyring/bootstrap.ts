// The keys of an install (roadmap#311). ensureKeys creates, once, the pepper
// of the token hashes (APP_SECRET on an existing install, so every API and
// kubectl token keeps working; random otherwise) and a data key while none is
// active or waiting. promotePending makes a waiting data key the one new
// values are sealed under, once every live process holds it, so no process
// ever meets a key it cannot read. Both run under one advisory lock, so
// processes starting together create one key, not several.
import { randomBytes } from 'node:crypto'

import { prisma } from '@/lib/db/prisma'

import { resolveKekProvider } from './kek'
import { escrowKey } from './recovery'

const LOCK = 'pxc-keyring'
/** A process not seen for this long is gone and is not waited for. */
const LIVE_MS = 120_000

export const PEPPER_KID = 'pepper'

function newKid(): string {
  return randomBytes(4).toString('hex')
}

export async function ensureKeys(createdBy: string | null = null): Promise<void> {
  const provider = resolveKekProvider()
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`
    if (!(await tx.encryptionKey.findUnique({ where: { kid: PEPPER_KID } }))) {
      const value = Buffer.from(process.env.APP_SECRET || randomBytes(32).toString('hex'), 'utf8')
      await tx.encryptionKey.create({
        data: { kid: PEPPER_KID, purpose: 'pepper', wrapped: await provider.wrap(value), kekRef: provider.ref, state: 'active', activatedAt: new Date(), createdBy },
      })
      await escrowKey(tx, PEPPER_KID, value)
    }
    const waiting = await tx.encryptionKey.count({ where: { purpose: 'dek', state: { in: ['active', 'pending'] } } })
    if (waiting === 0) await createPendingDek(tx, provider, createdBy)
  })
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0]

export async function createPendingDek(tx: Tx, provider = resolveKekProvider(), createdBy: string | null = null): Promise<string> {
  const kid = newKid()
  const dek = randomBytes(32)
  await tx.encryptionKey.create({
    data: { kid, purpose: 'dek', wrapped: await provider.wrap(dek), kekRef: provider.ref, state: 'pending', createdBy },
  })
  await escrowKey(tx, kid, dek)
  return kid
}

/** Activates the waiting data key when every live process holds it. */
export async function promotePending(): Promise<boolean> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`
    const pending = await tx.encryptionKey.findFirst({ where: { purpose: 'dek', state: 'pending' }, orderBy: { createdAt: 'asc' } })
    if (!pending) return false
    const live = await tx.encryptionKeyHolder.findMany({ where: { seenAt: { gte: new Date(Date.now() - LIVE_MS) } } })
    if (live.length === 0 || live.some(h => !h.kids.includes(pending.kid))) return false
    const now = new Date()
    await tx.encryptionKey.updateMany({ where: { purpose: 'dek', state: 'active' }, data: { state: 'retiring' } })
    await tx.encryptionKey.update({ where: { kid: pending.kid }, data: { state: 'active', activatedAt: now } })
    return true
  })
}
