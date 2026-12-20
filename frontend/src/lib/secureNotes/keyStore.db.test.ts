/**
 * Secure notes (issue #1596): the per-tenant key row, against a real schema.
 * The row holds no secret: salt, iteration count, and the hash of a proof
 * derived from the passphrase in the browser.
 */
import { createHash } from "node:crypto"

import { beforeEach, describe, expect, it, vi } from "vitest"

import { prismaTest, truncate } from "../../__tests__/setup/prisma-test"

vi.mock("@/lib/db/prisma", () => ({ prisma: prismaTest }))

const { MAX_PREVIOUS_KEYS } = await import("./block")
const {
  changeSecureNotesKey, createSecureNotesKey, deleteSecureNotesKey, getSecureNotesKey, parseKeyChange, parseKeyInput,
} = await import("./keyStore")

// The proof of the first passphrase (32 bytes in base64url) and the hash the server keeps of it.
const PROOF_SECRET = Buffer.alloc(32, 7).toString("base64url")
const PROOF_HASH = createHash("sha256").update(Buffer.alloc(32, 7)).digest("hex")

const KEY = { salt: "c2FsdHNhbHRzYWx0c2FsdA", iterations: 210_000, proofHash: PROOF_HASH }
const STORED = { ...KEY, previousKeys: [] }

const WRAPPED = "A".repeat(80)
const NEW_KEY = { salt: "bmV3c2FsdG5ld3NhbHRuZQ", iterations: 210_000, proofHash: "b".repeat(64) }
/** What a browser sends to replace KEY. */
const CHANGE = {
  ...NEW_KEY,
  proofSecret: PROOF_SECRET,
  previousKeys: [{ fingerprint: PROOF_HASH.slice(0, 16), wrappedKey: WRAPPED }],
}

async function tenant(id: string) {
  const now = new Date()
  await prismaTest.tenant.upsert({
    where: { id },
    create: { id, slug: id, name: id, createdAt: now, updatedAt: now, operatingModel: id === "default" ? null : "msp" },
    update: {},
  })
}

beforeEach(async () => {
  await truncate(["secure_notes_keys"])
  await tenant("default")
  await tenant("snk-t1")
})

describe("secure notes key store", () => {
  it("has no key for a tenant that never set one", async () => {
    expect(await getSecureNotesKey("snk-t1")).toBeNull()
  })

  it("stores the key of one tenant and gives it back", async () => {
    expect(await createSecureNotesKey("snk-t1", KEY, "user-1")).toBe("created")
    expect(await getSecureNotesKey("snk-t1")).toEqual(STORED)
  })

  it("keeps each tenant's key to itself", async () => {
    await createSecureNotesKey("snk-t1", KEY, "user-1")
    expect(await getSecureNotesKey("default")).toBeNull()
  })

  it("refuses to replace a key that exists, so no one overwrites the passphrase by accident", async () => {
    await createSecureNotesKey("snk-t1", KEY, "user-1")
    expect(await createSecureNotesKey("snk-t1", { ...KEY, proofHash: "b".repeat(64) }, "user-2")).toBe("exists")
    expect(await getSecureNotesKey("snk-t1")).toEqual(STORED)
  })

  it("deletes the key of one tenant only", async () => {
    await createSecureNotesKey("snk-t1", KEY, "user-1")
    await createSecureNotesKey("default", KEY, "user-1")
    expect(await deleteSecureNotesKey("snk-t1")).toBe(true)
    expect(await getSecureNotesKey("snk-t1")).toBeNull()
    expect(await getSecureNotesKey("default")).toEqual(STORED)
  })

  it("reports a delete with nothing to delete", async () => {
    expect(await deleteSecureNotesKey("snk-t1")).toBe(false)
  })

  it("goes when its tenant goes", async () => {
    await createSecureNotesKey("snk-t1", KEY, "user-1")
    await prismaTest.tenant.delete({ where: { id: "snk-t1" } })
    expect(await prismaTest.secureNotesKey.count({ where: { tenantId: "snk-t1" } })).toBe(0)
  })
})

describe("changing the key", () => {
  it("replaces the key and keeps the earlier one, wrapped", async () => {
    await createSecureNotesKey("snk-t1", KEY, "user-1")
    expect(await changeSecureNotesKey("snk-t1", parseKeyChange(CHANGE)!)).toBe("changed")
    expect(await getSecureNotesKey("snk-t1")).toEqual({ ...NEW_KEY, previousKeys: CHANGE.previousKeys })
  })

  it("refuses when the proof is not the one of the stored key: someone changed it meanwhile", async () => {
    await createSecureNotesKey("snk-t1", { ...KEY, proofHash: "c".repeat(64) }, "user-1")
    expect(await changeSecureNotesKey("snk-t1", parseKeyChange(CHANGE)!)).toBe("stale")
    expect(await getSecureNotesKey("snk-t1")).toEqual({ ...KEY, proofHash: "c".repeat(64), previousKeys: [] })
  })

  it("has nothing to change for a tenant without a key", async () => {
    expect(await changeSecureNotesKey("snk-t1", parseKeyChange(CHANGE)!)).toBe("no_key")
  })

  it("leaves the other tenants' keys alone", async () => {
    await createSecureNotesKey("snk-t1", KEY, "user-1")
    await createSecureNotesKey("default", KEY, "user-1")
    await changeSecureNotesKey("snk-t1", parseKeyChange(CHANGE)!)
    expect(await getSecureNotesKey("default")).toEqual(STORED)
  })

  it("reads a damaged list of earlier keys as none", async () => {
    await createSecureNotesKey("snk-t1", KEY, "user-1")
    await prismaTest.secureNotesKey.update({ where: { tenantId: "snk-t1" }, data: { previousKeys: { not: "a list" } } })
    expect(await getSecureNotesKey("snk-t1")).toEqual(STORED)
  })
})

describe("parseKeyChange", () => {
  it("accepts a change that keeps the replaced key first", () => {
    expect(parseKeyChange(CHANGE)).toEqual({ key: NEW_KEY, replacedProofHash: PROOF_HASH, previousKeys: CHANGE.previousKeys })
  })

  it("accepts earlier keys after the replaced one", () => {
    const previousKeys = [...CHANGE.previousKeys, { fingerprint: "0123456789abcdef", wrappedKey: WRAPPED }]
    expect(parseKeyChange({ ...CHANGE, previousKeys })?.previousKeys).toEqual(previousKeys)
  })

  it("drops what a browser sends beside the fields of a wrapped key", () => {
    const previousKeys = [{ ...CHANGE.previousKeys[0], extra: "x" }]
    expect(parseKeyChange({ ...CHANGE, previousKeys })?.previousKeys).toEqual(CHANGE.previousKeys)
  })

  it.each([
    ["a malformed new key", { ...CHANGE, salt: "abc" }],
    ["no proof of the current passphrase", { ...CHANGE, proofSecret: undefined }],
    ["a proof that is not 32 bytes", { ...CHANGE, proofSecret: "AAAA" }],
    ["the same key again", { ...CHANGE, proofHash: PROOF_HASH }],
    ["a change that drops the replaced key", { ...CHANGE, previousKeys: [] }],
    ["a replaced key that is not first", { ...CHANGE, previousKeys: [{ fingerprint: "0123456789abcdef", wrappedKey: WRAPPED }, ...CHANGE.previousKeys] }],
    ["the same earlier key twice", { ...CHANGE, previousKeys: [...CHANGE.previousKeys, ...CHANGE.previousKeys] }],
    ["a wrapped key of the wrong size", { ...CHANGE, previousKeys: [{ ...CHANGE.previousKeys[0], wrappedKey: "A".repeat(79) }] }],
    ["a fingerprint that is not 16 hex digits", { ...CHANGE, previousKeys: [...CHANGE.previousKeys, { fingerprint: "XYZ", wrappedKey: WRAPPED }] }],
    ["earlier keys that are not a list", { ...CHANGE, previousKeys: "none" }],
    ["more earlier keys than kept", {
      ...CHANGE,
      previousKeys: [
        ...CHANGE.previousKeys,
        ...Array.from({ length: MAX_PREVIOUS_KEYS }, (_, i) => ({ fingerprint: i.toString(16).padStart(16, "0"), wrappedKey: WRAPPED })),
      ],
    }],
    ["no body", null],
  ])("refuses %s", (_label, body) => {
    expect(parseKeyChange(body)).toBeNull()
  })
})

describe("parseKeyInput", () => {
  it("accepts a well-formed key", () => {
    expect(parseKeyInput(KEY)).toEqual(KEY)
  })

  it.each([
    ["a salt of the wrong length", { ...KEY, salt: "abc" }],
    ["a salt outside base64url", { ...KEY, salt: "c2FsdHNhbHRzYWx0c2Fsd+" }],
    ["too few iterations", { ...KEY, iterations: 1000 }],
    ["a fractional iteration count", { ...KEY, iterations: 210_000.5 }],
    ["a proof hash that is not 64 hex digits", { ...KEY, proofHash: "z".repeat(64) }],
    ["no body", null],
  ])("refuses %s", (_label, body) => {
    expect(parseKeyInput(body)).toBeNull()
  })
})
