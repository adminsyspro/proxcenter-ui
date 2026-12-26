import { beforeEach, describe, expect, it, vi } from "vitest"

const principalMock = vi.fn()
const permMock = vi.fn()

vi.mock("@/lib/auth/principal", () => ({ getPrincipal: () => principalMock() }))
vi.mock("@/lib/rbac", () => ({
  checkPermission: (...a: any[]) => permMock(...a),
  PERMISSIONS: { VM_NOTES_SECURE: "vm.notes.secure" },
}))

const { secureNotesAllowed, secureNotesDenied } = await import("./access")

beforeEach(() => {
  principalMock.mockReset().mockResolvedValue({ ok: true, principal: { kind: "session", userId: "u1" } })
  permMock.mockReset().mockResolvedValue(null)
})

describe("secureNotesAllowed", () => {
  it("lets a session holding vm.notes.secure on the guest through", async () => {
    expect(await secureNotesAllowed("conn:node:qemu:100")).toBe(true)
    expect(permMock).toHaveBeenCalledWith("vm.notes.secure", "vm", "conn:node:qemu:100")
  })

  it("asks for the right on another kind of resource when named", async () => {
    expect(await secureNotesAllowed("pbs-1", "pbs")).toBe(true)
    expect(permMock).toHaveBeenCalledWith("vm.notes.secure", "pbs", "pbs-1")
  })

  it("stops a session without vm.notes.secure on the guest", async () => {
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect(await secureNotesAllowed("conn:node:qemu:100")).toBe(false)
  })

  it("stops an API token without even asking for the permission", async () => {
    principalMock.mockResolvedValue({ ok: true, principal: { kind: "token", tenantId: "t1" } })
    expect(await secureNotesAllowed("conn:node:qemu:100")).toBe(false)
    expect(permMock).not.toHaveBeenCalled()
  })

  it("stops a caller with no principal", async () => {
    principalMock.mockResolvedValue({ ok: false })
    expect(await secureNotesAllowed("conn:node:qemu:100")).toBe(false)
  })
})

describe("secureNotesDenied", () => {
  it("answers 403 naming the permission", async () => {
    const res = secureNotesDenied()
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: "Permission denied: vm.notes.secure" })
  })
})
