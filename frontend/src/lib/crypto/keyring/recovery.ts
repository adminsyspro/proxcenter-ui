// Recovery key (roadmap#311). With a remote key-encrypting key, losing the
// KMS would lose every stored secret. The recovery key escrows the keys of the
// install: a hybrid X25519 + ML-KEM-1024 key pair whose public half stays in
// the database and seals every data key and the pepper as they are created,
// and whose private half is shown once, never stored. The escrow sits in the
// database for years, so it must hold against a future quantum computer (the
// ML-KEM part) and against a flaw in ML-KEM (the X25519 part). With the
// recovery key an administrator moves the keys to a new key-encrypting key.
//
// Escrow format: ephemeral X25519 public key "." ML-KEM-1024 ciphertext "."
// AES-256-GCM payload (iv.tag.data) under HKDF(X25519 secret || ML-KEM
// secret), base64. Public key: X25519 raw (32) || ML-KEM raw (1568), base64.
// Recovery key: X25519 private (32) || ML-KEM seed (64) in RFC 4648 base32,
// in groups of four.

import { createPrivateKey, createPublicKey, decapsulate, diffieHellman, encapsulate, generateKeyPairSync, hkdfSync, type KeyObject } from 'node:crypto'

import { audit } from '@/lib/audit'
import { prisma } from '@/lib/db/prisma'

import { openPayload, sealPayload } from './aead'
import { resolveKekProviders, type KekProvider } from './kek'
import { storedKek } from './kekSettings'
import { dropCardKek } from './kekSettingsStore'
import type { Actor } from './rotate'

export const RECOVERY_REF = 'recovery:v1'
export const RECOVERY_PUBLIC_KID = 'recovery-public'
const RECOVERY_INFO = 'proxcenter/recovery/v1'
const LOCK = 'pxc-keyring'
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

// X25519 raw keys inside fixed DER prefixes (RFC 8410).
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

export class RecoveryKeyExistsError extends Error {
  constructor() {
    super('a recovery key already exists')
  }
}

export class InvalidRecoveryKeyError extends Error {
  constructor() {
    super('this recovery key opens none of the escrowed keys')
  }
}

function base32(raw: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of raw) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out.match(/.{1,4}/g)!.join('-')
}

function fromBase32(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[^A-Z2-7]/g, '')
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch)
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

const X_PUB = 32
const X_PRIV = 32
const MLKEM = 'ml-kem-1024'

const rawPublic = (k: KeyObject) => k.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length)
const publicFromRaw = (raw: Buffer) => createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
const privateFromRaw = (raw: Buffer) => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' })

function hybridKey(xShared: Buffer, kemShared: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.concat([xShared, kemShared]), Buffer.alloc(0), RECOVERY_INFO, 32))
}

/** A new recovery key pair: the public half (base64) and the private half (raw). */
function newRecoveryPair(): { publicKey: string; privateRaw: Buffer } {
  const x = generateKeyPairSync('x25519')
  const kem = generateKeyPairSync(MLKEM)
  return {
    publicKey: Buffer.concat([rawPublic(x.publicKey), kem.publicKey.export({ format: 'raw-public' })]).toString('base64'),
    privateRaw: Buffer.concat([x.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(PKCS8_PREFIX.length), kem.privateKey.export({ format: 'raw-seed' })]),
  }
}

/** Seals a key under the recovery public key (base64). */
export function escrow(recoveryPublic: string, clear: Buffer): string {
  const pub = Buffer.from(recoveryPublic, 'base64')
  const eph = generateKeyPairSync('x25519')
  const xShared = diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(pub.subarray(0, X_PUB)) })
  const kemPublic = createPublicKey({ key: pub.subarray(X_PUB), format: 'raw-public', asymmetricKeyType: MLKEM })
  const { sharedKey, ciphertext } = encapsulate(kemPublic)
  const key = hybridKey(xShared, sharedKey)
  return `${rawPublic(eph.publicKey).toString('base64')}.${ciphertext.toString('base64')}.${sealPayload(key, clear)}`
}

function unescrow(privateRaw: Buffer, sealed: string): Buffer {
  const [ephB64, kemB64, ...payload] = sealed.split('.')
  const xShared = diffieHellman({ privateKey: privateFromRaw(privateRaw.subarray(0, X_PRIV)), publicKey: publicFromRaw(Buffer.from(ephB64, 'base64')) })
  const kemPrivate = createPrivateKey({ key: privateRaw.subarray(X_PRIV), format: 'raw-seed', asymmetricKeyType: MLKEM })
  const kemShared = decapsulate(kemPrivate, Buffer.from(kemB64, 'base64'))
  return openPayload(hybridKey(xShared, kemShared), payload.join('.'))
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0]

/** The recovery public key, if one was set. */
export async function recoveryPublic(tx: Tx | typeof prisma = prisma): Promise<string | null> {
  return (await tx.encryptionKey.findUnique({ where: { kid: RECOVERY_PUBLIC_KID } }))?.wrapped ?? null
}

/** Escrows one key under the recovery key, when one is set. */
export async function escrowKey(tx: Tx, kid: string, clear: Buffer): Promise<void> {
  const pub = await recoveryPublic(tx)
  if (!pub) return
  // State escrow: these rows are no active key (one active key per purpose).
  const data = { purpose: 'recovery', wrapped: escrow(pub, clear), kekRef: RECOVERY_REF, state: 'escrow' }
  await tx.encryptionKey.upsert({ where: { kid: `rec-${kid}` }, create: { kid: `rec-${kid}`, ...data }, update: data })
}

/**
 * Creates the recovery key and escrows every key of the install under it;
 * with replace, a new one takes the place of the existing one, which then
 * opens nothing (a key that leaked). Returns the recovery key, which is never
 * stored: shown once. The keys are unwrapped before the transaction (a KMS
 * call can take seconds).
 */
export async function createRecoveryKey(actor: Actor, options: { replace?: boolean } = {}): Promise<string> {
  if (!options.replace && (await recoveryPublic())) throw new RecoveryKeyExistsError()
  const { all } = resolveKekProviders()
  const byRef = new Map(all.map(p => [p.ref, p]))
  const rows = await prisma.encryptionKey.findMany({ where: { purpose: { in: ['dek', 'pepper'] } } })
  const clears: { kid: string; clear: Buffer }[] = []
  for (const row of rows) {
    const provider = byRef.get(row.kekRef)
    // A key retired before its KEK left the settings is held by no process
    // and opens nothing any more: there is nothing to escrow.
    if (!provider && row.state === 'retired') continue
    if (!provider) throw new Error(`key ${row.kid} is wrapped by ${row.kekRef}, which this process is not configured for`)
    clears.push({ kid: row.kid, clear: await provider.unwrap(row.wrapped) })
  }
  const { publicKey: pub, privateRaw } = newRecoveryPair()
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`
    if (await recoveryPublic(tx)) {
      if (!options.replace) throw new RecoveryKeyExistsError()
      await tx.encryptionKey.deleteMany({ where: { purpose: { in: ['recovery', 'recovery-public'] } } })
    }
    // A key created since they were read would be left out: try again.
    if ((await tx.encryptionKey.count({ where: { purpose: { in: ['dek', 'pepper'] } } })) !== rows.length) throw new Error('the keys changed while the recovery key was created: try again')
    await tx.encryptionKey.create({ data: { kid: RECOVERY_PUBLIC_KID, purpose: 'recovery-public', wrapped: pub, kekRef: RECOVERY_REF, state: 'escrow', createdBy: actor.userId ?? null } })
    for (const { kid, clear } of clears) await escrowKey(tx, kid, clear)
  })
  await audit({ action: 'encryption.recovery_key', category: 'security', resourceType: 'encryption_key', userId: actor.userId, userEmail: actor.userEmail ?? undefined, details: options.replace ? { replaced: true } : { created: true } })
  return base32(privateRaw)
}

/**
 * Moves every escrowed key to the current key-encrypting key with the
 * recovery key, after the previous one was lost. Each new wrapping is proven
 * by a round trip and made before the transaction. Returns how many moved.
 */
/** kekReset: the KMS set from the settings card was lost, the installation's configuration took over. */
export async function recoverWithKey(recoveryKey: string, actor: Actor): Promise<{ moved: number; kekReset: boolean }> {
  const raw = fromBase32(recoveryKey)
  if (raw.length !== X_PRIV + 64) throw new InvalidRecoveryKeyError()
  const escrowed = await prisma.encryptionKey.findMany({ where: { purpose: 'recovery' } })
  const clears: { kid: string; clear: Buffer }[] = []
  for (const row of escrowed) {
    try {
      clears.push({ kid: row.kid.slice('rec-'.length), clear: unescrow(raw, row.wrapped) })
    } catch {
      throw new InvalidRecoveryKeyError()
    }
  }
  let { current } = resolveKekProviders()
  let kekReset: string | undefined
  let prepared: { kid: string; wrapped: string }[]
  try {
    prepared = await wrapAll(current, clears)
  } catch (err) {
    // The KMS set from the settings card is lost or revoked: the keys come
    // back under the installation's own key-encrypting key (kek.env, else
    // APP_SECRET), and a KMS can be set again from the card.
    if (!storedKek()?.current) throw err
    kekReset = current.ref
    await dropCardKek(actor)
    current = resolveKekProviders().current
    prepared = await wrapAll(current, clears)
  }
  const target = current
  const moved = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`
    let count = 0
    for (const p of prepared) count += (await tx.encryptionKey.updateMany({ where: { kid: p.kid }, data: { wrapped: p.wrapped, kekRef: target.ref } })).count
    return count
  })
  await audit({ action: 'encryption.recovery_key', category: 'security', resourceType: 'encryption_key', userId: actor.userId, userEmail: actor.userEmail ?? undefined, details: { recovered: moved, to: target.ref, ...(kekReset ? { kekReset } : {}), ...(actor.ip ? { ip: actor.ip } : {}) } })
  return { moved, kekReset: kekReset !== undefined }
}

/** Each key wrapped by the key-encrypting key, proven by a round trip, before any write. */
async function wrapAll(current: KekProvider, clears: { kid: string; clear: Buffer }[]): Promise<{ kid: string; wrapped: string }[]> {
  const out: { kid: string; wrapped: string }[] = []
  for (const { kid, clear } of clears) {
    const wrapped = await current.wrap(clear)
    if (!(await current.unwrap(wrapped)).equals(clear)) throw new Error(`the key-encrypting key ${current.ref} does not give the keys back: check its settings`)
    out.push({ kid, wrapped })
  }
  return out
}
