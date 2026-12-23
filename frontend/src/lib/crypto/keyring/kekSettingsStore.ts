// The key-encrypting key set from the settings card, in the database
// (roadmap#311). Every process reads it at each keyring refresh (30 s); a
// change keeps the previous key-encrypting key readable until every key has
// moved to the new one (rotate.ts rewrapIfReady), then forgets it.
import { randomBytes } from 'node:crypto'

import { audit } from '@/lib/audit'
import { prisma } from '@/lib/db/prisma'

import { resolveKekProvider, resolveKekProviders, type KekProvider } from './kek'
import {
  isKmsKind, KekSettingsError, mergeSettings, openKekSettings, sealKekSettings, setStoredKek, storedKek,
  type KekRecord, type KekSettings, type KmsKind,
} from './kekSettings'

const ROW_ID = 'kek'

type Actor = { userId?: string; userEmail?: string | null }

export class KekChangeInProgressError extends Error {}
export class RecoveryKeyRequiredError extends Error {}
/** The new key-encrypting key did not give a test key back: the message names the provider and the HTTP status, never a secret. */
export class KekTestFailedError extends Error {}

function appSecret(): string {
  const secret = process.env.APP_SECRET
  if (!secret) throw new KekSettingsError('APP_SECRET is missing: set the key-encrypting key in kek.env')
  return secret
}

/** Reads the record into this process; none means the installation's configuration. */
export async function loadStoredKek(): Promise<void> {
  const row = await prisma.encryptionKekSettings.findUnique({ where: { id: ROW_ID } })
  if (!row) {
    setStoredKek(undefined)
    return
  }
  let record: KekRecord
  try {
    record = openKekSettings(appSecret(), row.sealed)
  } catch {
    throw new Error('the key-encrypting key set from the settings cannot be read with this APP_SECRET')
  }
  setStoredKek(record, row.sealed)
}

async function store(record: KekRecord | null, actor: Actor): Promise<void> {
  if (!record || (!record.current && !record.previous)) {
    await prisma.encryptionKekSettings.deleteMany({ where: { id: ROW_ID } })
    setStoredKek(undefined)
    return
  }
  const sealed = sealKekSettings(appSecret(), record)
  // A change that settles by itself keeps the name of who made it.
  const by = actor.userId === undefined ? {} : { updatedBy: actor.userId }
  await prisma.encryptionKekSettings.upsert({
    where: { id: ROW_ID },
    create: { id: ROW_ID, sealed, ...by },
    update: { sealed, ...by },
  })
  setStoredKek(record, sealed)
}

async function roundTrip(settings: Record<string, string | undefined>): Promise<string> {
  let provider: KekProvider
  try {
    provider = resolveKekProvider(settings)
    const probe = randomBytes(32)
    if (!(await provider.unwrap(await provider.wrap(probe))).equals(probe)) throw new Error('the key does not come back')
  } catch (err) {
    throw new KekTestFailedError((err as Error).message)
  }
  return provider.ref
}

async function keysUnder(ref: string): Promise<number> {
  return prisma.encryptionKey.count({ where: { purpose: { in: ['dek', 'pepper'] }, kekRef: ref } })
}

export interface KekChangeInput {
  /** A KMS, or 'config' to go back to the installation's configuration (kek.env). */
  kind: KmsKind | 'config'
  settings?: Record<string, unknown>
}

/**
 * Sets the key-encrypting key from the card, once a round trip proves the new
 * one gives a key back. The keys move to it in the background once every
 * running process can use it; one change at a time. Returns the new ref.
 */
export async function setKekFromCard(input: KekChangeInput, actor: Actor): Promise<{ ref: string; changed: boolean }> {
  await loadStoredKek()
  const stored = storedKek()
  const { current: inUse } = resolveKekProviders()
  if (stored?.previous && (await keysUnder(previousRef(stored)) > 0)) throw new KekChangeInProgressError()

  let next: KekSettings | null
  let ref: string
  if (input.kind === 'config') {
    next = null
    ref = await roundTrip(process.env)
  } else {
    if (!isKmsKind(input.kind)) throw new KekSettingsError('unknown key management service')
    next = mergeSettings(input.kind, input.settings ?? {}, stored?.current ?? null)
    ref = await roundTrip({ APP_SECRET: process.env.APP_SECRET, ...next })
    // A KMS holds the key-encrypting key: without a recovery key, losing
    // access to it would lose every secret.
    if (!(await prisma.encryptionKey.count({ where: { purpose: 'recovery-public' } }))) throw new RecoveryKeyRequiredError()
  }

  const changed = ref !== inUse.ref
  // Same key, new credential or settings: nothing moves.
  const previous: KekRecord['previous'] = changed ? (stored?.current ?? 'base') : (stored?.previous ?? null)
  await store({ current: next, previous: changed ? previous : null }, actor)
  await audit({
    action: 'encryption.set_kek', category: 'security', resourceType: 'encryption_key',
    userId: actor.userId, userEmail: actor.userEmail ?? undefined, details: { from: inUse.ref, to: ref, source: next ? 'settings' : 'config' },
  })
  return { ref, changed }
}

function previousRef(record: KekRecord): string {
  const prev = record.previous
  if (!prev) return ''
  return (prev === 'base' ? resolveKekProvider(process.env) : resolveKekProvider({ APP_SECRET: process.env.APP_SECRET, ...prev })).ref
}

/** Forgets the key-encrypting key a change left once no key is under it any more. */
export async function settleKekChange(): Promise<boolean> {
  const stored = storedKek()
  if (!stored?.previous) return false
  let ref: string
  try {
    ref = previousRef(stored)
  } catch {
    ref = ''
  }
  if (ref && (await keysUnder(ref)) > 0) return false
  await store({ current: stored.current, previous: null }, {})
  return true
}

/**
 * The recovery found the key-encrypting key set from the card unusable (a
 * KMS lost or revoked): the installation's configuration takes over.
 */
export async function dropCardKek(actor: Actor): Promise<void> {
  await store(null, actor)
}
