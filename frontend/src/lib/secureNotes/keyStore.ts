/**
 * Secure notes (issue #1596): the per-tenant key row. No secret here: the
 * passphrase and the AES key stay in the browser (crypto.ts).
 */
import { createHash } from "node:crypto"

import { prisma } from "@/lib/db/prisma"

import { MAX_ITERATIONS, MAX_PREVIOUS_KEYS, MIN_ITERATIONS, type PreviousKey } from "./block"

export interface SecureNotesKeyData {
  salt: string
  iterations: number
  proofHash: string
}

/** The key row as a browser reads it: the key, and the earlier keys it wraps. */
export interface StoredSecureNotesKey extends SecureNotesKeyData {
  previousKeys: PreviousKey[]
}

/** A passphrase change, checked: the new key, and what it must replace. */
export interface SecureNotesKeyChange {
  key: SecureNotesKeyData
  /** SHA-256 of the proof the browser sent: the change applies only to the key with this hash. */
  replacedProofHash: string
  previousKeys: PreviousKey[]
}

const SALT = /^[A-Za-z0-9_-]{22}$/
const PROOF_HASH = /^[0-9a-f]{64}$/
/** 32 bytes in base64url. */
const PROOF_SECRET = /^[A-Za-z0-9_-]{43}$/
const FINGERPRINT = /^[0-9a-f]{16}$/
/** 12-byte nonce, 32 key bytes, 16-byte tag, in base64url. */
const WRAPPED_KEY = /^[A-Za-z0-9_-]{80}$/

/** A list of wrapped keys with distinct fingerprints, or null. */
function parsePreviousKeys(value: unknown): PreviousKey[] | null {
  if (!Array.isArray(value) || value.length > MAX_PREVIOUS_KEYS) return null
  const out: PreviousKey[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const { fingerprint, wrappedKey } = (item ?? {}) as Record<string, unknown>
    if (
      typeof fingerprint !== "string" || !FINGERPRINT.test(fingerprint) || seen.has(fingerprint) ||
      typeof wrappedKey !== "string" || !WRAPPED_KEY.test(wrappedKey)
    ) {
      return null
    }
    seen.add(fingerprint)
    out.push({ fingerprint, wrappedKey })
  }
  return out
}

/** The key a browser sends, or null when any field is malformed. */
export function parseKeyInput(body: unknown): SecureNotesKeyData | null {
  const b = (body ?? {}) as Record<string, unknown>
  const { salt, iterations, proofHash } = b
  if (
    typeof salt !== "string" || !SALT.test(salt) ||
    typeof iterations !== "number" || !Number.isInteger(iterations) ||
    iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS ||
    typeof proofHash !== "string" || !PROOF_HASH.test(proofHash)
  ) {
    return null
  }
  return { salt, iterations, proofHash }
}

/**
 * The body of a passphrase change, or null when it is malformed. The body
 * carries `proofSecret`, the proof of the passphrase being replaced, and
 * `previousKeys`, which must start with the replaced key: a change never
 * strands the notes sealed under the key it replaces.
 */
export function parseKeyChange(body: unknown): SecureNotesKeyChange | null {
  const key = parseKeyInput(body)
  const { proofSecret, previousKeys: sent } = (body ?? {}) as Record<string, unknown>
  if (!key || typeof proofSecret !== "string" || !PROOF_SECRET.test(proofSecret)) return null

  const replacedProofHash = createHash("sha256").update(Buffer.from(proofSecret, "base64url")).digest("hex")
  const previousKeys = parsePreviousKeys(sent)
  if (
    !previousKeys || key.proofHash === replacedProofHash ||
    previousKeys[0]?.fingerprint !== replacedProofHash.slice(0, 16)
  ) {
    return null
  }
  return { key, replacedProofHash, previousKeys }
}

export async function getSecureNotesKey(tenantId: string): Promise<StoredSecureNotesKey | null> {
  const row = await prisma.secureNotesKey.findUnique({
    where: { tenantId },
    select: { salt: true, iterations: true, proofHash: true, previousKeys: true },
  })
  return row && { ...row, previousKeys: parsePreviousKeys(row.previousKeys) ?? [] }
}

/** Never replaces an existing key: a passphrase change is changeSecureNotesKey. */
export async function createSecureNotesKey(
  tenantId: string,
  data: SecureNotesKeyData,
  createdBy: string | null,
): Promise<"created" | "exists"> {
  const { count } = await prisma.secureNotesKey.createMany({
    data: [{ tenantId, ...data, createdBy }],
    skipDuplicates: true,
  })
  return count === 1 ? "created" : "exists"
}

/**
 * One conditional write: the key is replaced only while it is still the one
 * the caller proved to know. Two changes at once cannot both land, and the
 * earlier keys of the first are not overwritten by the second ("stale").
 */
export async function changeSecureNotesKey(
  tenantId: string,
  change: SecureNotesKeyChange,
): Promise<"changed" | "stale" | "no_key"> {
  const { count } = await prisma.secureNotesKey.updateMany({
    where: { tenantId, proofHash: change.replacedProofHash },
    data: { ...change.key, previousKeys: change.previousKeys.map(k => ({ ...k })) },
  })
  if (count === 1) return "changed"
  return (await prisma.secureNotesKey.count({ where: { tenantId } })) ? "stale" : "no_key"
}

export async function deleteSecureNotesKey(tenantId: string): Promise<boolean> {
  const { count } = await prisma.secureNotesKey.deleteMany({ where: { tenantId } })
  return count === 1
}
