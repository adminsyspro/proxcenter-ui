/**
 * Secure notes (issue #1596): encryption runs in the browser, with WebCrypto.
 * The server only ever sees the block (block.ts) and, per tenant, the salt,
 * the iteration count and a hash of the proof below.
 *
 * passphrase (NFC, trimmed) --PBKDF2-SHA512(salt, iterations)--> 64 bytes
 *   bytes  0..31  AES-256-GCM key, imported non-extractable
 *   bytes 32..63  proof, 32 random-looking bytes; SHA-256(proof) in hex is
 *                 the proof hash the server stores, its first 16 digits the
 *                 fingerprint in each block
 *
 * seal: deflate-raw the UTF-8 text, AES-256-GCM with a random 12-byte nonce,
 * additional data = "pxc-secure:v1:<fingerprint>:<salt>:<iterations>", so
 * the header cannot be changed without the tag failing.
 *
 * Changing the passphrase rewrites no note. The new key wraps the 32 bytes
 * of each earlier key (AES-256-GCM, additional data
 * "pxc-secure-key:v1:<wrapping fingerprint>:<wrapped fingerprint>"), the
 * server keeps those wrapped keys, and a browser that unlocks with the new
 * passphrase unwraps them to read the older notes. New notes are sealed with
 * the new key only, so someone who knew an earlier passphrase reads nothing
 * written after the change.
 */
import { MAX_PREVIOUS_KEYS, formatSecureBlock, parseSecureBlock, type PreviousKey } from "./block"

/** OWASP Password Storage Cheat Sheet: PBKDF2-HMAC-SHA512, 210,000 iterations. */
export const DEFAULT_ITERATIONS = 210_000
export const MIN_PASSPHRASE_LENGTH = 12

/** Enough to open a note: an earlier key of the tenant is only ever this. */
export interface OpenKey {
  key: CryptoKey
  fingerprint: string
}

/** The key notes are sealed with. */
export interface SecureKey extends OpenKey {
  proofHash: string
  salt: string
  iterations: number
}

export type SecureNoteErrorCode = "format" | "other-key" | "tampered"

export class SecureNoteError extends Error {
  readonly code: SecureNoteErrorCode

  constructor(code: SecureNoteErrorCode) {
    super(`Secure note: ${code}`)
    this.name = "SecureNoteError"
    this.code = code
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

function toB64url(bytes: Uint8Array): string {
  let bin = ""
  for (const b of bytes) bin += String.fromCodePoint(b)
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

function fromB64url(text: string): Uint8Array<ArrayBuffer> {
  const bin = atob(text.replaceAll("-", "+").replaceAll("_", "/"))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.codePointAt(i) ?? 0
  return out
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")
}

/** What CompressionStream and DecompressionStream both are. */
type ByteTransform = { readable: ReadableStream<Uint8Array<ArrayBuffer>>; writable: WritableStream<BufferSource> }

async function pipeThrough(data: Uint8Array<ArrayBuffer>, stream: ByteTransform): Promise<Uint8Array<ArrayBuffer>> {
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(data)
      controller.close()
    },
  })
  return new Uint8Array(await new Response(source.pipeThrough(stream)).arrayBuffer())
}

function normalisePassphrase(passphrase: string): string {
  return passphrase.normalize("NFC").trim()
}

export function passphraseProblem(passphrase: string): "too-short" | null {
  return [...normalisePassphrase(passphrase)].length < MIN_PASSPHRASE_LENGTH ? "too-short" : null
}

export function generateSalt(): string {
  return toB64url(crypto.getRandomValues(new Uint8Array(16)))
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
}

/** The 64 derived bytes: key, then proof. The caller wipes them. */
async function deriveBytes(passphrase: string, salt: string, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  const material = await crypto.subtle.importKey("raw", enc.encode(normalisePassphrase(passphrase)), "PBKDF2", false, ["deriveBits"])
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-512", salt: fromB64url(salt), iterations }, material, 512)
  )
}

async function keyFromBytes(bytes: Uint8Array<ArrayBuffer>, salt: string, iterations: number): Promise<SecureKey> {
  const key = await crypto.subtle.importKey("raw", bytes.slice(0, 32), "AES-GCM", false, ["encrypt", "decrypt", "unwrapKey"])
  const proofHash = await sha256Hex(bytes.slice(32))
  return { key, fingerprint: proofHash.slice(0, 16), proofHash, salt, iterations }
}

export async function deriveSecureKey(passphrase: string, salt: string, iterations: number): Promise<SecureKey> {
  const bytes = await deriveBytes(passphrase, salt, iterations)
  try {
    return await keyFromBytes(bytes, salt, iterations)
  } finally {
    bytes.fill(0)
  }
}

function wrapParams(iv: Uint8Array<ArrayBuffer>, wrapping: string, wrapped: string): AesGcmParams {
  return { name: "AES-GCM", iv, additionalData: enc.encode(`pxc-secure-key:v1:${wrapping}:${wrapped}`) }
}

async function wrapKeyBytes(raw: Uint8Array<ArrayBuffer>, fingerprint: string, k: SecureKey): Promise<PreviousKey> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const sealed = new Uint8Array(await crypto.subtle.encrypt(wrapParams(iv, k.fingerprint, fingerprint), k.key, raw))
  const out = new Uint8Array(iv.length + sealed.length)
  out.set(iv)
  out.set(sealed, iv.length)
  return { fingerprint, wrappedKey: toB64url(out) }
}

/** Nonce and ciphertext of a wrapped key, or null when it is not base64url. */
function splitWrapped(wrappedKey: string): { iv: Uint8Array<ArrayBuffer>; sealed: Uint8Array<ArrayBuffer> } | null {
  try {
    const bytes = fromB64url(wrappedKey)
    return { iv: bytes.slice(0, 12), sealed: bytes.slice(12) }
  } catch {
    return null
  }
}

/**
 * The tenant's earlier keys, opened with the current one. They can decrypt
 * and nothing else, and their bytes never reach JavaScript. An entry that
 * does not open (damaged, or wrapped with another key) is left out.
 */
export async function unwrapPreviousKeys(k: SecureKey, entries: PreviousKey[]): Promise<OpenKey[]> {
  const out: OpenKey[] = []
  for (const entry of entries) {
    const parts = splitWrapped(entry.wrappedKey)
    if (!parts) continue
    try {
      const key = await crypto.subtle.unwrapKey(
        "raw", parts.sealed, k.key, wrapParams(parts.iv, k.fingerprint, entry.fingerprint), "AES-GCM", false, ["decrypt"]
      )
      out.push({ key, fingerprint: entry.fingerprint })
    } catch {
      // not ours to open
    }
  }
  return out
}

export interface KeyChange {
  key: SecureKey
  /** The proof of the passphrase being replaced: the server hashes it to check the caller knew it. */
  proofSecret: string
  /** The replaced key, then every earlier one, all wrapped with the new key. */
  previousKeys: PreviousKey[]
}

/**
 * A new passphrase for the tenant, given the current one. Throws
 * SecureNoteError("other-key") when `oldPassphrase` is not the current one.
 */
export async function changePassphrase(
  current: Pick<SecureKey, "salt" | "iterations" | "proofHash">,
  previous: PreviousKey[],
  oldPassphrase: string,
  newPassphrase: string,
  iterations: number = DEFAULT_ITERATIONS,
): Promise<KeyChange> {
  const oldBytes = await deriveBytes(oldPassphrase, current.salt, current.iterations)
  const salt = generateSalt()
  const newBytes = await deriveBytes(newPassphrase, salt, iterations)
  try {
    if ((await sha256Hex(oldBytes.slice(32))) !== current.proofHash) throw new SecureNoteError("other-key")
    const oldFingerprint = current.proofHash.slice(0, 16)
    const oldKey = await crypto.subtle.importKey("raw", oldBytes.slice(0, 32), "AES-GCM", false, ["decrypt"])
    const key = await keyFromBytes(newBytes, salt, iterations)

    const previousKeys = [await wrapKeyBytes(oldBytes.slice(0, 32), oldFingerprint, key)]
    for (const entry of previous) {
      if (previousKeys.length >= MAX_PREVIOUS_KEYS) break
      const parts = splitWrapped(entry.wrappedKey)
      if (!parts) continue
      let raw: Uint8Array<ArrayBuffer>
      try {
        raw = new Uint8Array(await crypto.subtle.decrypt(wrapParams(parts.iv, oldFingerprint, entry.fingerprint), oldKey, parts.sealed))
      } catch {
        continue
      }
      previousKeys.push(await wrapKeyBytes(raw, entry.fingerprint, key))
      raw.fill(0)
    }
    return { key, proofSecret: toB64url(oldBytes.slice(32)), previousKeys }
  } finally {
    oldBytes.fill(0)
    newBytes.fill(0)
  }
}

function additionalData(fingerprint: string, salt: string, iterations: number): Uint8Array<ArrayBuffer> {
  return enc.encode(`pxc-secure:v1:${fingerprint}:${salt}:${iterations}`)
}

export async function sealSecureNote(text: string, k: SecureKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const packed = await pipeThrough(enc.encode(text), new CompressionStream("deflate-raw"))
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: additionalData(k.fingerprint, k.salt, k.iterations) },
    k.key,
    packed
  )
  return formatSecureBlock({
    fingerprint: k.fingerprint,
    salt: k.salt,
    iterations: k.iterations,
    iv: toB64url(iv),
    ciphertext: toB64url(new Uint8Array(sealed)),
  })
}

export async function openSecureNote(block: string, k: OpenKey): Promise<string> {
  const p = parseSecureBlock(block)
  if (!p) throw new SecureNoteError("format")
  if (p.fingerprint !== k.fingerprint) throw new SecureNoteError("other-key")
  let packed: ArrayBuffer
  try {
    packed = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64url(p.iv), additionalData: additionalData(p.fingerprint, p.salt, p.iterations) },
      k.key,
      fromB64url(p.ciphertext)
    )
  } catch {
    throw new SecureNoteError("tampered")
  }
  return dec.decode(await pipeThrough(new Uint8Array(packed), new DecompressionStream("deflate-raw")))
}
