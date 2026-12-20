import { describe, expect, it } from "vitest"

import { MAX_PREVIOUS_KEYS, PVE_DESCRIPTION_MAX, formatSecureBlock, parseSecureBlock, type PreviousKey } from "./block"
import {
  MIN_PASSPHRASE_LENGTH,
  SecureNoteError,
  changePassphrase,
  deriveSecureKey,
  generateSalt,
  openSecureNote,
  passphraseProblem,
  sealSecureNote,
  unwrapPreviousKeys,
} from "./crypto"

// The floor accepted by the block format: keeps the suite fast.
const IT = 100_000
const SALT = "c2FsdHNhbHRzYWx0c2FsdA" // 16 bytes

describe("generateSalt", () => {
  it("returns 16 random bytes in base64url", () => {
    const a = generateSalt()
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(generateSalt()).not.toBe(a)
  })
})

describe("passphraseProblem", () => {
  it("refuses a passphrase shorter than the minimum", () => {
    expect(passphraseProblem("a".repeat(MIN_PASSPHRASE_LENGTH - 1))).toBe("too-short")
  })

  it("accepts a passphrase of the minimum length", () => {
    expect(passphraseProblem("a".repeat(MIN_PASSPHRASE_LENGTH))).toBeNull()
  })

  it("counts characters, not the surrounding spaces", () => {
    expect(passphraseProblem(`  ${"a".repeat(MIN_PASSPHRASE_LENGTH - 1)}  `)).toBe("too-short")
  })
})

describe("deriveSecureKey", () => {
  it("gives the same fingerprint and proof hash for the same passphrase and salt", async () => {
    const a = await deriveSecureKey("correct horse battery", SALT, IT)
    const b = await deriveSecureKey("correct horse battery", SALT, IT)
    expect(a.fingerprint).toBe(b.fingerprint)
    expect(a.proofHash).toBe(b.proofHash)
  })

  it("gives another fingerprint for another passphrase", async () => {
    const a = await deriveSecureKey("correct horse battery", SALT, IT)
    const b = await deriveSecureKey("correct horse battery!", SALT, IT)
    expect(a.fingerprint).not.toBe(b.fingerprint)
  })

  it("gives another fingerprint for another salt", async () => {
    const a = await deriveSecureKey("correct horse battery", SALT, IT)
    const b = await deriveSecureKey("correct horse battery", generateSalt(), IT)
    expect(a.fingerprint).not.toBe(b.fingerprint)
  })

  it("derives the fingerprint from the proof hash the server stores", async () => {
    const k = await deriveSecureKey("correct horse battery", SALT, IT)
    expect(k.proofHash).toMatch(/^[0-9a-f]{64}$/)
    expect(k.fingerprint).toBe(k.proofHash.slice(0, 16))
  })

  it("keeps the AES key out of reach of page scripts", async () => {
    const k = await deriveSecureKey("correct horse battery", SALT, IT)
    expect(k.key.extractable).toBe(false)
  })

  it("normalises the passphrase, so a composed and a decomposed accent match", async () => {
    const a = await deriveSecureKey("clé de l'équipe juridique", SALT, IT)
    const b = await deriveSecureKey("cle\u0301 de l'e\u0301quipe juridique", SALT, IT)
    expect(a.fingerprint).toBe(b.fingerprint)
  })
})

describe("sealSecureNote / openSecureNote", () => {
  it("round-trips Markdown with tables and accents", async () => {
    const k = await deriveSecureKey("correct horse battery", SALT, IT)
    const text = "# Dossier 2026-118\n\n| Compte | Mot de passe |\n|---|---|\n| légal | s3cr3t |"
    const block = await sealSecureNote(text, k)
    expect(await openSecureNote(block, k)).toBe(text)
  })

  it("writes a block that carries the key's salt, iterations and fingerprint", async () => {
    const k = await deriveSecureKey("correct horse battery", SALT, IT)
    const parsed = parseSecureBlock(await sealSecureNote("x", k))
    expect(parsed).toMatchObject({ fingerprint: k.fingerprint, salt: SALT, iterations: IT })
  })

  it("never reuses a nonce", async () => {
    const k = await deriveSecureKey("correct horse battery", SALT, IT)
    const a = parseSecureBlock(await sealSecureNote("same", k))
    const b = parseSecureBlock(await sealSecureNote("same", k))
    expect(a?.iv).not.toBe(b?.iv)
  })

  it("compresses, so a repetitive table fits in far less than its own size", async () => {
    const k = await deriveSecureKey("correct horse battery", SALT, IT)
    const text = "| host | user | password |\n|---|---|---|\n" + "| srv-legal-01 | admin | changeme |\n".repeat(300)
    expect(text.length).toBeGreaterThan(PVE_DESCRIPTION_MAX)
    expect((await sealSecureNote(text, k)).length).toBeLessThan(1000)
  })

  it("reports a block sealed with another key as such, without trying it", async () => {
    const mine = await deriveSecureKey("correct horse battery", SALT, IT)
    const other = await deriveSecureKey("another team passphrase", SALT, IT)
    const block = await sealSecureNote("x", other)
    await expect(openSecureNote(block, mine)).rejects.toMatchObject({ code: "other-key" })
  })

  it("refuses a block whose ciphertext was altered", async () => {
    const k = await deriveSecureKey("correct horse battery", SALT, IT)
    const p = parseSecureBlock(await sealSecureNote("secret text", k))!
    const flipped = (p.ciphertext[0] === "A" ? "B" : "A") + p.ciphertext.slice(1)
    await expect(openSecureNote(formatSecureBlock({ ...p, ciphertext: flipped }), k))
      .rejects.toMatchObject({ code: "tampered" })
  })

  it("refuses a block whose header was altered, since the header is authenticated", async () => {
    const k = await deriveSecureKey("correct horse battery", SALT, IT)
    const p = parseSecureBlock(await sealSecureNote("secret text", k))!
    // Same key, so only the authenticated header differs.
    const forged = formatSecureBlock({ ...p, iterations: IT + 1 })
    await expect(openSecureNote(forged, k)).rejects.toMatchObject({ code: "tampered" })
  })

  it("refuses text that is not a block", async () => {
    const k = await deriveSecureKey("correct horse battery", SALT, IT)
    await expect(openSecureNote("<!-- hello -->", k)).rejects.toBeInstanceOf(SecureNoteError)
    await expect(openSecureNote("<!-- hello -->", k)).rejects.toMatchObject({ code: "format" })
  })
})

describe("changePassphrase", () => {
  const OLD = "legal hold team 2026"
  const NEW = "rotated passphrase 2027"

  async function sha256Hex(b64url: string): Promise<string> {
    const bytes = Uint8Array.from(atob(b64url.replaceAll("-", "+").replaceAll("_", "/")), c => c.codePointAt(0) ?? 0)
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("")
  }

  it("gives a new key, under a new salt", async () => {
    const old = await deriveSecureKey(OLD, SALT, IT)
    const change = await changePassphrase(old, [], OLD, NEW, IT)
    expect(change.key.salt).not.toBe(SALT)
    expect(change.key.fingerprint).not.toBe(old.fingerprint)
    expect(change.key.iterations).toBe(IT)
  })

  it("lets the new key open a note sealed before the change", async () => {
    const old = await deriveSecureKey(OLD, SALT, IT)
    const block = await sealSecureNote("root / hunter2", old)
    const change = await changePassphrase(old, [], OLD, NEW, IT)

    expect(change.previousKeys.map(p => p.fingerprint)).toEqual([old.fingerprint])
    const [previous] = await unwrapPreviousKeys(change.key, change.previousKeys)
    expect(previous.fingerprint).toBe(old.fingerprint)
    expect(await openSecureNote(block, previous)).toBe("root / hunter2")
  })

  it("carries every earlier key across a second change, newest first", async () => {
    const first = await deriveSecureKey(OLD, SALT, IT)
    const block = await sealSecureNote("from the first era", first)
    const second = await changePassphrase(first, [], OLD, NEW, IT)
    const third = await changePassphrase(second.key, second.previousKeys, NEW, "third passphrase 2028", IT)

    expect(third.previousKeys.map(p => p.fingerprint)).toEqual([second.key.fingerprint, first.fingerprint])
    const opened = await unwrapPreviousKeys(third.key, third.previousKeys)
    const era = opened.find(k => k.fingerprint === first.fingerprint)
    expect(era).toBeDefined()
    expect(await openSecureNote(block, era!)).toBe("from the first era")
  })

  it("proves the old passphrase with the preimage of the stored proof hash", async () => {
    const old = await deriveSecureKey(OLD, SALT, IT)
    const change = await changePassphrase(old, [], OLD, NEW, IT)
    expect(change.proofSecret).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await sha256Hex(change.proofSecret)).toBe(old.proofHash)
  })

  it("refuses a wrong old passphrase", async () => {
    const old = await deriveSecureKey(OLD, SALT, IT)
    await expect(changePassphrase(old, [], "not the passphrase", NEW, IT)).rejects.toMatchObject({ code: "other-key" })
  })

  it("keeps the wrapped keys opaque to another key", async () => {
    const old = await deriveSecureKey(OLD, SALT, IT)
    const change = await changePassphrase(old, [], OLD, NEW, IT)
    const stranger = await deriveSecureKey("someone else entirely", SALT, IT)
    expect(await unwrapPreviousKeys(stranger, change.previousKeys)).toEqual([])
  })

  it("skips an entry whose fingerprint was swapped", async () => {
    const old = await deriveSecureKey(OLD, SALT, IT)
    const change = await changePassphrase(old, [], OLD, NEW, IT)
    const swapped = [{ ...change.previousKeys[0], fingerprint: "0123456789abcdef" }]
    expect(await unwrapPreviousKeys(change.key, swapped)).toEqual([])
  })

  it("drops an earlier entry it cannot open rather than failing the change", async () => {
    const first = await deriveSecureKey(OLD, SALT, IT)
    const second = await changePassphrase(first, [], OLD, NEW, IT)
    const damaged = [{ fingerprint: first.fingerprint, wrappedKey: "A".repeat(80) }]
    const third = await changePassphrase(second.key, damaged, NEW, "third passphrase 2028", IT)
    expect(third.previousKeys.map(p => p.fingerprint)).toEqual([second.key.fingerprint])
  })

  it("keeps at most MAX_PREVIOUS_KEYS, the newest ones", async () => {
    let key = await deriveSecureKey(OLD, SALT, IT)
    let previous: PreviousKey[] = []
    const fingerprints: string[] = []
    for (let i = 0; i < MAX_PREVIOUS_KEYS + 2; i++) {
      fingerprints.unshift(key.fingerprint)
      const change = await changePassphrase(key, previous, i === 0 ? OLD : `passphrase number ${i - 1}`, `passphrase number ${i}`, IT)
      key = change.key
      previous = change.previousKeys
    }
    expect(previous.map(p => p.fingerprint)).toEqual(fingerprints.slice(0, MAX_PREVIOUS_KEYS))
  })

  it("gives previous keys that cannot seal", async () => {
    const old = await deriveSecureKey(OLD, SALT, IT)
    const change = await changePassphrase(old, [], OLD, NEW, IT)
    const [previous] = await unwrapPreviousKeys(change.key, change.previousKeys)
    expect(previous.key.usages).toEqual(["decrypt"])
    expect(previous.key.extractable).toBe(false)
  })
})
