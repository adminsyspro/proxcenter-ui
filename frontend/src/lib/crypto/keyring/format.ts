// Sealed value formats (roadmap#311).
//
//   legacy  iv.tag.data                 AES-256-GCM under sha256(APP_SECRET)
//   v2      v2:<kid>:iv.tag.data        AES-256-GCM under the data key <kid>
//
// Each part is base64 (standard); kid is 8 lowercase hex chars.

const KID = /^[0-9a-f]{8}$/
// iv = 12 bytes (16 base64 chars), tag = 16 bytes (24 chars with padding).
const PAYLOAD_SOURCE = '[A-Za-z0-9+/]{16}\\.[A-Za-z0-9+/]{22}==\\.[A-Za-z0-9+/]+={0,2}'
const PAYLOAD = new RegExp(`^${PAYLOAD_SOURCE}$`)
const V2_PREFIX = 'v2:'

/**
 * A sealed value anywhere in a text, legacy or v2 (prefix included), for the
 * code that finds secrets embedded in larger strings (configuration backup).
 */
export const SEALED_VALUE_SOURCE = `(?:v2:[0-9a-f]{8}:)?${PAYLOAD_SOURCE}`

export type Sealed = { version: 'legacy' } | { version: 'v2'; kid: string; payload: string }

/** Says how a stored value is sealed; null when it is not a sealed value. */
export function parseSealed(value: string): Sealed | null {
  if (value.startsWith(V2_PREFIX)) {
    const parts = value.split(':')
    if (parts.length !== 3) return null
    const [, kid, payload] = parts
    return KID.test(kid) && PAYLOAD.test(payload) ? { version: 'v2', kid, payload } : null
  }
  return PAYLOAD.test(value) ? { version: 'legacy' } : null
}

export function formatV2(kid: string, payload: string): string {
  if (!KID.test(kid)) throw new Error('invalid kid')
  return `${V2_PREFIX}${kid}:${payload}`
}

export function isValidKid(kid: string): boolean {
  return KID.test(kid)
}

/** True when the value is sealed, in either format; clear text never matches. */
export function isSealedSecret(value: string): boolean {
  return parseSealed(value) !== null
}
