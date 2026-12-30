import { createHash } from "node:crypto"

import { beforeEach, describe, expect, it, vi } from "vitest"

import { callRoute, readJson } from "@/__tests__/setup/route-test"
import { isSensitiveKey } from "@/lib/syslog/format"

const permMock = vi.fn()
const principalMock = vi.fn()
const tenantMock = vi.fn()
const getMock = vi.fn()
const createMock = vi.fn()
const deleteMock = vi.fn()
const changeMock = vi.fn()
const auditMock = vi.fn()

vi.mock("@/lib/rbac", () => ({
  checkPermission: (...a: any[]) => permMock(...a),
  PERMISSIONS: { VM_NOTES_SECURE: "vm.notes.secure", ADMIN_SETTINGS: "admin.settings" },
}))
vi.mock("@/lib/auth/principal", () => ({ getPrincipal: () => principalMock() }))
vi.mock("@/lib/tenant", () => ({ getCurrentTenantId: () => tenantMock() }))
vi.mock("@/lib/audit", () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock("@/lib/audit/withAudit", () => ({ withAudit: (_s: unknown, h: any) => h }))
vi.mock("@/lib/secureNotes/keyStore", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/secureNotes/keyStore")>()),
  getSecureNotesKey: (...a: any[]) => getMock(...a),
  createSecureNotesKey: (...a: any[]) => createMock(...a),
  deleteSecureNotesKey: (...a: any[]) => deleteMock(...a),
  changeSecureNotesKey: (...a: any[]) => changeMock(...a),
}))

const KEY = { salt: "c2FsdHNhbHRzYWx0c2FsdA", iterations: 210_000, proofHash: "a".repeat(64) }
const STORED = { ...KEY, previousKeys: [{ fingerprint: "0123456789abcdef", wrappedKey: "B".repeat(80) }] }

// A passphrase change: the proof of the replaced passphrase, and the replaced key wrapped with the new one.
const PROOF_SECRET = Buffer.alloc(32, 7).toString("base64url")
const REPLACED_HASH = createHash("sha256").update(Buffer.alloc(32, 7)).digest("hex")
const NEW_KEY = { salt: "bmV3c2FsdG5ld3NhbHRuZQ", iterations: 210_000, proofHash: "b".repeat(64) }
const CHANGE = {
  ...NEW_KEY,
  proofSecret: PROOF_SECRET,
  previousKeys: [{ fingerprint: REPLACED_HASH.slice(0, 16), wrappedKey: "A".repeat(80) }],
}
const forbidden = () => new Response(JSON.stringify({ error: "denied" }), { status: 403 })

beforeEach(() => {
  vi.clearAllMocks()
  permMock.mockResolvedValue(null)
  principalMock.mockResolvedValue({ ok: true, principal: { kind: "session", userId: "u1", tenantId: "t1" } })
  tenantMock.mockResolvedValue("t1")
  getMock.mockResolvedValue(STORED)
  createMock.mockResolvedValue("created")
  changeMock.mockResolvedValue("changed")
  deleteMock.mockResolvedValue(true)
})

const route = () => import("./route")

describe("GET /api/v1/secure-notes/key", () => {
  it("gives the tenant's salt, iterations, proof hash and wrapped earlier keys to a holder of vm.notes.secure", async () => {
    const res = await callRoute((await route()).GET, {})
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ data: { configured: true, ...STORED, canReset: true } })
    expect(permMock).toHaveBeenCalledWith("vm.notes.secure")
    expect(getMock).toHaveBeenCalledWith("t1")
  })

  it("says so when the tenant has no passphrase yet", async () => {
    getMock.mockResolvedValue(null)
    expect(await readJson(await callRoute((await route()).GET, {}))).toEqual({ data: { configured: false, canReset: true } })
  })

  it("tells a user without admin.settings that they cannot reset", async () => {
    permMock.mockImplementation(async (p: string) => (p === "admin.settings" ? forbidden() : null))
    expect(await readJson(await callRoute((await route()).GET, {}))).toMatchObject({ data: { canReset: false } })
  })

  it("stops a user without vm.notes.secure before reading the key", async () => {
    permMock.mockResolvedValue(forbidden())
    expect((await callRoute((await route()).GET, {})).status).toBe(403)
    expect(getMock).not.toHaveBeenCalled()
  })

  it("refuses an API token: secure notes are for people with the passphrase", async () => {
    principalMock.mockResolvedValue({ ok: true, principal: { kind: "token", tenantId: "t1" } })
    expect((await callRoute((await route()).GET, {})).status).toBe(403)
    expect(getMock).not.toHaveBeenCalled()
  })

  it("refuses an anonymous caller", async () => {
    principalMock.mockResolvedValue({ ok: true, principal: null })
    expect((await callRoute((await route()).GET, {})).status).toBe(401)
  })
})

describe("POST /api/v1/secure-notes/key", () => {
  it("stores the tenant's first key and audits it without the proof hash", async () => {
    const res = await callRoute((await route()).POST, { method: "POST", body: KEY })
    expect(res.status).toBe(201)
    expect(createMock).toHaveBeenCalledWith("t1", KEY, "u1")
    expect(auditMock).toHaveBeenCalledTimes(1)
    const entry = auditMock.mock.calls[0][0]
    expect(entry).toMatchObject({ action: "create", category: "security", resourceType: "secure_notes_key", resourceId: "t1" })
    expect(JSON.stringify(entry)).not.toContain(KEY.proofHash)
  })

  it("answers 409 when the tenant already has a key", async () => {
    createMock.mockResolvedValue("exists")
    const res = await callRoute((await route()).POST, { method: "POST", body: KEY })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: "key_exists" })
  })

  it("answers 400 on a malformed key, before writing", async () => {
    const res = await callRoute((await route()).POST, { method: "POST", body: { ...KEY, iterations: 10 } })
    expect(res.status).toBe(400)
    expect(createMock).not.toHaveBeenCalled()
  })

  it("stops a user without vm.notes.secure", async () => {
    permMock.mockResolvedValue(forbidden())
    expect((await callRoute((await route()).POST, { method: "POST", body: KEY })).status).toBe(403)
    expect(createMock).not.toHaveBeenCalled()
  })
})

describe("PUT /api/v1/secure-notes/key", () => {
  const put = async (body: Record<string, unknown> = CHANGE) => callRoute((await route()).PUT, { method: "PUT", body })

  it("changes the passphrase under admin.settings, the replaced key kept wrapped", async () => {
    const res = await put()
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ data: { configured: true } })
    expect(permMock).toHaveBeenCalledWith("admin.settings")
    expect(changeMock).toHaveBeenCalledWith("t1", { key: NEW_KEY, replacedProofHash: REPLACED_HASH, previousKeys: CHANGE.previousKeys })
  })

  it("audits the change without the proof nor any wrapped key", async () => {
    await put()
    expect(auditMock).toHaveBeenCalledTimes(1)
    const entry = auditMock.mock.calls[0][0]
    expect(entry).toMatchObject({
      action: "update", category: "security", resourceType: "secure_notes_key", resourceId: "t1",
      details: { iterations: 210_000, previousKeys: 1 },
    })
    const text = JSON.stringify(entry)
    expect(text).not.toContain(PROOF_SECRET)
    expect(text).not.toContain(CHANGE.previousKeys[0].wrappedKey)
    expect(text).not.toContain(NEW_KEY.proofHash)
  })

  it("names the proof and the wrapped keys so that the audit of a refused change redacts them", () => {
    expect(isSensitiveKey("proofSecret")).toBe(true)
    expect(isSensitiveKey("wrappedKey")).toBe(true)
  })

  it("answers 409 key_changed when someone else changed the passphrase meanwhile", async () => {
    changeMock.mockResolvedValue("stale")
    const res = await put()
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: "key_changed" })
    expect(auditMock).not.toHaveBeenCalled()
  })

  it("answers 404 when the tenant has no passphrase to change", async () => {
    changeMock.mockResolvedValue("no_key")
    const res = await put()
    expect(res.status).toBe(404)
    expect(await readJson(res)).toEqual({ error: "no_key" })
  })

  it("answers 400 on a change that would drop the replaced key, before writing", async () => {
    const res = await put({ ...CHANGE, previousKeys: [] })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: "invalid_key" })
    expect(changeMock).not.toHaveBeenCalled()
  })

  it("stops a holder of vm.notes.secure who lacks admin.settings", async () => {
    permMock.mockImplementation(async (p: string) => (p === "admin.settings" ? forbidden() : null))
    expect((await put()).status).toBe(403)
    expect(changeMock).not.toHaveBeenCalled()
  })

  it("refuses an API token", async () => {
    principalMock.mockResolvedValue({ ok: true, principal: { kind: "token", tenantId: "t1" } })
    expect((await put()).status).toBe(403)
    expect(changeMock).not.toHaveBeenCalled()
  })
})

describe("DELETE /api/v1/secure-notes/key", () => {
  it("resets the tenant's key under admin.settings and audits it", async () => {
    const res = await callRoute((await route()).DELETE, { method: "DELETE" })
    expect(res.status).toBe(200)
    expect(permMock).toHaveBeenCalledWith("admin.settings")
    expect(deleteMock).toHaveBeenCalledWith("t1")
    expect(auditMock.mock.calls[0][0]).toMatchObject({ action: "delete", category: "security", resourceId: "t1" })
  })

  it("stops a holder of vm.notes.secure who lacks admin.settings", async () => {
    permMock.mockImplementation(async (p: string) => (p === "admin.settings" ? forbidden() : null))
    expect((await callRoute((await route()).DELETE, { method: "DELETE" })).status).toBe(403)
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it("answers 404 when there is no key to reset", async () => {
    deleteMock.mockResolvedValue(false)
    expect((await callRoute((await route()).DELETE, { method: "DELETE" })).status).toBe(404)
    expect(auditMock).not.toHaveBeenCalled()
  })
})
