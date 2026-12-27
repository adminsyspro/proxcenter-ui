// Rotation of the data key, retirement of the old one and change of the
// key-encrypting key (roadmap#311). A rotation only creates a waiting data
// key: the heartbeat makes it active once every live process holds it
// (bootstrap.ts), the migration moves the stored secrets to it (migrate.ts),
// and the old key retires once nothing is left under it on either side.
// Every action is audited with key ids and provider names only.

import { audit } from '@/lib/audit'
import { hasServerFeature } from '@/lib/auth/requireEnterprise'
import { prisma } from '@/lib/db/prisma'
import { Features } from '@/lib/license/features'

import { firstKeyFrom, insertPendingDek, prepareDek } from './bootstrap'
import { resolveKekProviders } from './kek'
import { formOf, storedKek, type KekForm } from './kekSettings'
import { loadStoredKek } from './kekSettingsStore'
import { recoveryPublic } from './recovery'

const LOCK = 'pxc-keyring'
/** A process not seen for this long is gone and is not waited for. */
const LIVE_MS = 120_000
/** An orchestrator not seen for this long: the install runs without one. */
const ORCHESTRATOR_GONE_MS = 24 * 60 * 60 * 1000

export interface Actor {
  userId?: string
  userEmail?: string | null
  /** The address of a request made without a session (the key recovery). */
  ip?: string
}

export class RotationInProgressError extends Error {
  constructor() {
    super('a data key rotation is still under way: a new key waits or the previous one retires')
  }
}

// One rotation at a time, until the previous key has retired: chaining them
// leaves several keys retiring at once and adds nothing (a key leaked is left
// behind by the first rotation already).
const IN_FLIGHT = { purpose: 'dek', state: { in: ['pending', 'retiring'] } }

/** Creates a waiting data key; the heartbeat activates it. */
export async function rotateDek(actor: Actor): Promise<{ kid: string }> {
  if (await prisma.encryptionKey.count({ where: IN_FLIGHT })) throw new RotationInProgressError()
  const prepared = await prepareDek() // the KMS call, before the transaction
  const kid = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`
    if (await tx.encryptionKey.count({ where: IN_FLIGHT })) throw new RotationInProgressError()
    return insertPendingDek(tx, prepared, actor.userId ?? null)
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
 * being the active one. A retired key seals nothing more but stays readable.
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
      // Kept wrapped and escrowed, read-only: a process that had not
      // refreshed yet may still have sealed a value under it, which then
      // opens and moves to the active key.
      await tx.encryptionKey.update({ where: { kid: key.kid }, data: { state: 'retired', retiredAt: new Date() } })
      out.push(key.kid)
    }
    return out
  })
  for (const kid of retired) {
    await audit({ action: 'encryption.retire_dek', category: 'security', resourceType: 'encryption_key', resourceId: kid, details: { kid } })
  }
  return retired
}

/** A key-encrypting key held by a KMS: losing it loses every key under it. */
export function isRemoteKekRef(ref: string): boolean {
  return ['vault', 'ovh', 'scaleway'].includes(ref.split(':')[0])
}

let warnedRecoveryKey = false
let warnedLicense = false

/** Keys wait before moving under a KMS: for a recovery key, then for the Enterprise licence. Said once in the log. */
async function kmsWaits(ref: string): Promise<boolean> {
  if (!(await recoveryPublic())) {
    if (!warnedRecoveryKey) console.warn(`[keyring] the keys wait for a recovery key before moving under ${ref}: create one in Settings > HTTPS / Certificates`)
    warnedRecoveryKey = true
    return true
  }
  if (!(await hasServerFeature(Features.KEY_MANAGEMENT))) {
    if (!warnedLicense) console.warn(`[keyring] the keys stay under the previous key-encrypting key: an external KMS (${ref}) needs the Enterprise licence`)
    warnedLicense = true
    return true
  }
  return false
}

/**
 * Moves every key (data keys, retired ones included, and the pepper) still
 * wrapped by another key-encrypting key to the current one, once every live
 * process can use the current one. Each new wrapping is proven by a round
 * trip first (a policy allowing encrypt only, a wrong format), and nothing
 * moves under a KMS before a recovery key escrows the keys (roadmap#311),
 * nor without the Enterprise licence (key_management), whether the KMS comes
 * from kek.env or from the card: the keys then stay readable under the
 * previous key-encrypting key. Moving back from a KMS never needs it.
 * The KMS calls run outside the transaction. Returns how many keys moved.
 */
export async function rewrapIfReady(actor: Actor = {}): Promise<number> {
  const { current, all } = resolveKekProviders()
  const byRef = new Map(all.map(p => [p.ref, p]))
  const stale = await prisma.encryptionKey.findMany({ where: { purpose: { in: ['dek', 'pepper'] }, kekRef: { not: current.ref } } })
  if (stale.length === 0) return 0
  const live = await prisma.encryptionKeyHolder.findMany({ where: { seenAt: { gte: new Date(Date.now() - LIVE_MS) } } })
  if (live.length === 0 || live.some(h => !h.kekRefs.includes(current.ref))) return 0
  if (isRemoteKekRef(current.ref) && (await kmsWaits(current.ref))) return 0
  const prepared: { kid: string; old: string; oldRef: string; wrapped: string }[] = []
  for (const row of stale) {
    const provider = byRef.get(row.kekRef)
    if (!provider) continue // wrapped by a key this process cannot use: left for one that can
    const clear = await provider.unwrap(row.wrapped)
    const wrapped = await current.wrap(clear)
    if (!(await current.unwrap(wrapped)).equals(clear)) {
      console.error(`[keyring] the key-encrypting key ${current.ref} does not give key ${row.kid} back: the keys stay where they are`)
      return 0
    }
    prepared.push({ kid: row.kid, old: row.wrapped, oldRef: row.kekRef, wrapped })
  }
  const moved = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`
    const from = new Set<string>()
    for (const p of prepared) {
      // Unchanged since it was read: another process may have moved it first.
      const r = await tx.encryptionKey.updateMany({ where: { kid: p.kid, wrapped: p.old, kekRef: p.oldRef }, data: { wrapped: p.wrapped, kekRef: current.ref } })
      if (r.count > 0) from.add(p.oldRef)
    }
    return [...from]
  })
  if (moved.length === 0) return 0
  const count = await prisma.encryptionKey.count({ where: { purpose: { in: ['dek', 'pepper'] }, kekRef: current.ref } })
  await audit({
    action: 'encryption.change_kek', category: 'security', resourceType: 'encryption_key',
    userId: actor.userId, userEmail: actor.userEmail ?? undefined, details: { from: moved, to: current.ref },
  })
  return count
}

export interface KeyringStatus {
  /** source: set from the settings card, or the installation's configuration (kek.env, APP_SECRET by default). */
  provider: { kind: string; ref: string; source: 'settings' | 'config' }
  /** The KMS set from the card, to fill its form: never a credential. */
  kekForm: KekForm | null
  /** Keys not yet under the current key-encrypting key, while they move to it. */
  kekChange: { pending: number } | null
  activeKid: string | null
  /** When the first data key of a cluster comes into use, while it waits for the nodes to be updated. */
  firstKeyFrom: Date | null
  keys: { kid: string; state: string; createdAt: Date; activatedAt: Date | null; createdBy: string | null }[]
  remaining: Record<string, number>
  holders: { role: string; node: string; seenAt: Date; kids: string[]; writesV2: boolean }[]
  /** A recovery key escrows the keys (its private half is never stored). */
  recoveryKey: boolean
  /** Why the keys wait before moving to the configured key-encrypting key. */
  rewrapBlocked: 'recovery_key_required' | 'license_required' | null
}

/** What the status card shows: no wrapped value, no key material. */
export async function keyringStatus(): Promise<KeyringStatus> {
  await loadStoredKek()
  const { current } = resolveKekProviders()
  const [keys, usage, holders, recovery, stale] = await Promise.all([
    prisma.encryptionKey.findMany({ where: { purpose: 'dek', state: { not: 'retired' } }, orderBy: { createdAt: 'asc' } }),
    prisma.encryptionKeyUsage.findMany(),
    prisma.encryptionKeyHolder.findMany({ where: { seenAt: { gte: new Date(Date.now() - LIVE_MS) } }, orderBy: [{ role: 'asc' }, { node: 'asc' }] }),
    prisma.encryptionKey.count({ where: { purpose: 'recovery-public' } }),
    prisma.encryptionKey.count({ where: { purpose: { in: ['dek', 'pepper'] }, kekRef: { not: current.ref } } }),
  ])
  const remaining: Record<string, number> = {}
  for (const u of usage) remaining[u.kid] = (remaining[u.kid] ?? 0) + u.remaining
  const activeKid = keys.find(k => k.state === 'active')?.kid ?? null
  const card = storedKek()?.current ?? null
  let rewrapBlocked: KeyringStatus['rewrapBlocked'] = null
  if (stale > 0 && isRemoteKekRef(current.ref)) {
    if (recovery === 0) rewrapBlocked = 'recovery_key_required'
    else if (!(await hasServerFeature(Features.KEY_MANAGEMENT))) rewrapBlocked = 'license_required'
  }
  return {
    provider: { kind: current.ref.split(':')[0], ref: current.ref, source: card ? 'settings' : 'config' },
    kekForm: card ? formOf(card) : null,
    kekChange: stale > 0 ? { pending: stale } : null,
    activeKid,
    firstKeyFrom: firstKeyFrom(keys.find(k => k.state === 'pending'), activeKid !== null),
    keys: keys.map(k => ({ kid: k.kid, state: k.state, createdAt: k.createdAt, activatedAt: k.activatedAt, createdBy: k.createdBy })),
    remaining,
    holders: holders.map(h => ({ role: h.role, node: h.node, seenAt: h.seenAt, kids: h.kids, writesV2: h.writesV2 })),
    recoveryKey: recovery > 0,
    rewrapBlocked,
  }
}
