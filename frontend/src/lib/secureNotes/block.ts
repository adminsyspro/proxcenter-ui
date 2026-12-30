/**
 * Secure notes (issue #1596): the encrypted part of a guest's notes lives in
 * its Proxmox description, inside one HTML comment, so it travels with the
 * guest through backups, restores and clones. Proxmox and ProxCenter both
 * hide HTML comments from the rendered notes.
 *
 *   <!-- pxc-secure:v1:<fingerprint>:<salt>:<iterations>:<iv>:<ciphertext> -->
 *
 * fingerprint  16 hex digits naming the key (see crypto.ts)
 * salt         PBKDF2 salt, 16 bytes, base64url
 * iterations   PBKDF2-SHA512 iteration count
 * iv           AES-256-GCM nonce, 12 bytes, base64url
 * ciphertext   AES-256-GCM output (deflate-raw of the UTF-8 text, tag appended), base64url
 *
 * The salt and the iteration count are in the block so that the passphrase
 * alone decrypts it, without ProxCenter or its database. base64url has no
 * "-" pair and no ">", so the comment cannot be closed early.
 *
 * Pure module: used by the notes route and by the browser.
 */

/** maxLength of the qemu and lxc `description` field (QemuServer.pm, LXC/Config.pm). */
export const PVE_DESCRIPTION_MAX = 8192

export const MIN_ITERATIONS = 100_000
export const MAX_ITERATIONS = 10_000_000

/**
 * A key the tenant used before a passphrase change, wrapped with the key in
 * use now (crypto.ts): the current passphrase opens the notes of every
 * earlier one. Kept with the tenant's key row, newest first.
 */
export interface PreviousKey {
  fingerprint: string
  /** base64url of a 12-byte nonce, then AES-256-GCM(current key, the 32 key bytes). */
  wrappedKey: string
}

export const MAX_PREVIOUS_KEYS = 32

/**
 * What scripts/secure-notes-recover.mjs needs, beside the current
 * passphrase, to open a note written under an earlier one without
 * ProxCenter. Nothing in it is of use without that passphrase.
 */
export interface RecoveryKit {
  format: "pxc-secure-kit:v1"
  salt: string
  iterations: number
  previousKeys: PreviousKey[]
}

export function recoveryKit(key: { salt: string; iterations: number; previousKeys: PreviousKey[] }): RecoveryKit {
  return { format: "pxc-secure-kit:v1", salt: key.salt, iterations: key.iterations, previousKeys: key.previousKeys }
}

export interface SecureBlockFields {
  fingerprint: string
  salt: string
  iterations: number
  iv: string
  ciphertext: string
}

export interface ParsedSecureBlock extends SecureBlockFields {
  version: 1
}

const B64URL = "[A-Za-z0-9_-]"
const BLOCK_BODY =
  `<!-- pxc-secure:v1:([0-9a-f]{16}):(${B64URL}{22}):(\\d{6,8}):(${B64URL}{16}):(${B64URL}+) -->`

const BLOCK_EXACT = new RegExp(`^${BLOCK_BODY}$`)
const BLOCK_ANYWHERE = new RegExp(BLOCK_BODY)
const BLOCK_EVERYWHERE = new RegExp(BLOCK_BODY, "g")

export function formatSecureBlock(f: SecureBlockFields): string {
  return `<!-- pxc-secure:v1:${f.fingerprint}:${f.salt}:${f.iterations}:${f.iv}:${f.ciphertext} -->`
}

export function parseSecureBlock(block: string): ParsedSecureBlock | null {
  const m = BLOCK_EXACT.exec(block)
  if (!m) return null
  const iterations = Number(m[3])
  if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) return null
  return { version: 1, fingerprint: m[1], salt: m[2], iterations, iv: m[4], ciphertext: m[5] }
}

/**
 * Whether `text` holds a comment shaped like a secure block, one that does
 * not parse included. Public notes never carry one: the routes refuse it.
 */
export function looksLikeSecureBlock(text: string): boolean {
  return BLOCK_ANYWHERE.test(text)
}

/**
 * Takes the secure block out of a description: the first comment that
 * parses as one. A lookalike that does not parse stays in the public notes,
 * where the user sees it rather than losing it, and never stands for the
 * block: placed before the real one, it would otherwise hide it from every
 * reader and let the next public edit drop it.
 */
export function splitSecureBlock(description: string): { content: string; block: string | null } {
  for (const m of description.matchAll(BLOCK_EVERYWHERE)) {
    if (!parseSecureBlock(m[0])) continue
    const before = description.slice(0, m.index).trimEnd()
    const after = description.slice(m.index + m[0].length).trimStart()
    const content = before && after ? `${before}\n\n${after}` : before || after
    return { content, block: m[0] }
  }
  return { content: description, block: null }
}

const SECURE_COMMENT = /<!--\s*pxc-secure(?::|%3A)[\s\S]*?(?:-->|$)/gi

/**
 * `text` without any secure block, for the readers that never show one. Wider
 * than splitSecureBlock: a block cut short, of an unknown version or
 * percent-encoded (a Proxmox config file) goes too.
 */
export function withoutSecureBlocks(text: string, replacement = ""): string {
  return text.replace(SECURE_COMMENT, () => replacement)
}

/** The description to write: the public notes, then the block after a blank line. */
export function joinSecureBlock(content: string, block: string | null): string {
  if (!block) return content
  const head = content.trimEnd()
  return head ? `${head}\n\n${block}` : block
}
