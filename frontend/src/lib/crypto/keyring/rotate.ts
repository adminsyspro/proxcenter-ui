// Rotation of the data key, retirement of the old one and change of the
// key-encrypting key (roadmap#311). A rotation only creates a waiting data
// key: the heartbeat makes it active once every live process holds it
// (bootstrap.ts), the migration moves the stored secrets to it (migrate.ts),
// and the old key retires once nothing is left under it on either side.
// Every action is audited with key ids and provider names only.

import { audit } from '@/lib/audit'
import { prisma } from '@/lib/db/prisma'

import { createPendingDek } from './bootstrap'
import { resolveKekProviders } from './kek'

const LOCK = 'pxc-keyring'
/** A process not seen for this long is gone and is not waited for. */
const LIVE_MS = 120_000
/** An orchestrator not seen for this long: the install runs without one. */
const ORCHESTRATOR_GONE_MS = 24 * 60 * 60 * 1000

export interface Actor {
  userId?: string
  userEmail?: string | null
}

export class RotationInProgressError extends Error {
  constructor() {
    super('a data key rotation is already waiting for every process to hold the new key')
  }
}

/** Creates a waiting data key; the heartbeat activates it. */
export async function rotateDek(actor: Actor): Promise<{ kid: string }> {
  const kid = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`
    if (await tx.encryptionKey.count({ where: { purpose: 'dek', state: 'pending' } })) throw new RotationInProgressError()
    return createPendingDek(tx, undefined, actor.userId ?? null)
  })
  await audit({
    action: 'encryption.rotate_dek', category: 'security', resourceType: 'encryption_key', resourceId: kid,
    userId: actor.userId, userEmail: actor.userEmail ?? undefined, details: { kid },
  })
  return { kid }
}

/**
 * Retires the retiring data keys nothing is left under: zero on the frontend
 * side, and on the orchestrator side unless no orchestrator was seen for a
 * day (an install without one), each count taken after the key stopped
 * being the active one.
 */
export async function retireIfUnused(): Promise<string[]> {
  const retired = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`
    const retiring = await tx.encryptionKey.findMany({ where: { purpose: 'dek', state: 'retiring' } })
    if (retiring.length === 0) return []
    const active = await tx.encryptionKey.findFirst({ where: { purpose: 'dek', state: 'active' } })
    const since = active?.activatedAt ?? new Date(0)
    const orchestratorSeen = await tx.encryptionKeyHolder.count({
      where: { role: 'orchestrator', seenAt: { gte: new Date(Date.now() - ORCHESTRATOR_GONE_MS) } },
    })
    const sides = orchestratorSeen > 0 ? ['frontend', 'orchestrator'] : ['frontend']
    const out: string[] = []
    for (const key of retiring) {
      const counts = await tx.encryptionKeyUsage.findMany({ where: { kid: key.kid, side: { in: sides } } })
      const done = sides.every(side => {
        const c = counts.find(u => u.side === side)
        return c !== undefined && c.remaining === 0 && c.checkedAt >= since
      })
      if (!done) continue
      await tx.encryptionKey.update({ where: { kid: key.kid }, data: { state: 'retired', retiredAt: new Date() } })
      await tx.encryptionKey.deleteMany({ where: { kid: `rec-${key.kid}` } }) // its recovery escrow
      out.push(key.kid)
    }
    return out
  })
  for (const kid of retired) {
    await audit({ action: 'encryption.retire_dek', category: 'security', resourceType: 'encryption_key', resourceId: kid, details: { kid } })
  }
  return retired
}

/**
 * Moves every key (data keys, pepper) still wrapped by another
 * key-encrypting key to the current one, once every live process can use
 * the current one. Returns how many keys moved.
 */
export async function rewrapIfReady(actor: Actor = {}): Promise<number> {
  const { current, all } = resolveKekProviders()
  const byRef = new Map(all.map(p => [p.ref, p]))
  const moved = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`
    const stale = await tx.encryptionKey.findMany({ where: { purpose: { in: ['dek', 'pepper'] }, state: { not: 'retired' }, kekRef: { not: current.ref } } })
    if (stale.length === 0) return []
    const live = await tx.encryptionKeyHolder.findMany({ where: { seenAt: { gte: new Date(Date.now() - LIVE_MS) } } })
    if (live.length === 0 || live.some(h => !h.kekRefs.includes(current.ref))) return []
    const from = new Set<string>()
    for (const row of stale) {
      const provider = byRef.get(row.kekRef)
      if (!provider) continue // wrapped by a key this process cannot use: left for one that can
      const wrapped = await current.wrap(await provider.unwrap(row.wrapped))
      await tx.encryptionKey.update({ where: { kid: row.kid }, data: { wrapped, kekRef: current.ref } })
      from.add(row.kekRef)
    }
    return [...from]
  }, { timeout: 30_000 })
  if (moved.length === 0) return 0
  const count = await prisma.encryptionKey.count({ where: { purpose: { in: ['dek', 'pepper'] }, state: { not: 'retired' }, kekRef: current.ref } })
  await audit({
    action: 'encryption.change_kek', category: 'security', resourceType: 'encryption_key',
    userId: actor.userId, userEmail: actor.userEmail ?? undefined, details: { from: moved, to: current.ref },
  })
  return count
}

export interface KeyringStatus {
  provider: { kind: string; ref: string }
  activeKid: string | null
  keys: { kid: string; state: string; createdAt: Date; activatedAt: Date | null; createdBy: string | null }[]
  remaining: Record<string, number>
  holders: { role: string; node: string; seenAt: Date; kids: string[]; writesV2: boolean }[]
  /** A recovery key escrows the keys (its private half is never stored). */
  recoveryKey: boolean
}

/** What the status card shows: no wrapped value, no key material. */
export async function keyringStatus(): Promise<KeyringStatus> {
  const { current } = resolveKekProviders()
  const [keys, usage, holders, recovery] = await Promise.all([
    prisma.encryptionKey.findMany({ where: { purpose: 'dek', state: { not: 'retired' } }, orderBy: { createdAt: 'asc' } }),
    prisma.encryptionKeyUsage.findMany(),
    prisma.encryptionKeyHolder.findMany({ where: { seenAt: { gte: new Date(Date.now() - LIVE_MS) } }, orderBy: [{ role: 'asc' }, { node: 'asc' }] }),
    prisma.encryptionKey.count({ where: { purpose: 'recovery-public' } }),
  ])
  const remaining: Record<string, number> = {}
  for (const u of usage) remaining[u.kid] = (remaining[u.kid] ?? 0) + u.remaining
  return {
    provider: { kind: current.ref.split(':')[0], ref: current.ref },
    activeKid: keys.find(k => k.state === 'active')?.kid ?? null,
    keys: keys.map(k => ({ kid: k.kid, state: k.state, createdAt: k.createdAt, activatedAt: k.activatedAt, createdBy: k.createdBy })),
    remaining,
    holders: holders.map(h => ({ role: h.role, node: h.node, seenAt: h.seenAt, kids: h.kids, writesV2: h.writesV2 })),
    recoveryKey: recovery > 0,
  }
}
