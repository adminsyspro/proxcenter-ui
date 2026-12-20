import { beforeEach, describe, expect, it, vi } from "vitest"

const tenantMock = vi.fn()
const getMock = vi.fn()

vi.mock("@/lib/tenant", () => ({ getCurrentTenantId: () => tenantMock() }))
vi.mock("./keyStore", () => ({ getSecureNotesKey: (...a: any[]) => getMock(...a) }))

import { keyChangedResponse, sealedWithCurrentKey } from "./currentKey"

const block = (fingerprint: string) =>
  `<!-- pxc-secure:v1:${fingerprint}:AAAAAAAAAAAAAAAAAAAAAA:210000:BBBBBBBBBBBBBBBB:Q2lwaGVydGV4dA -->`
const keyOf = (fingerprint: string) => ({ salt: "s", iterations: 210_000, proofHash: fingerprint + "0".repeat(48), previousKeys: [] })

beforeEach(() => {
  vi.clearAllMocks()
  tenantMock.mockResolvedValue("t1")
  getMock.mockResolvedValue(keyOf("0123456789abcdef"))
})

describe("sealedWithCurrentKey", () => {
  it("accepts a block sealed with the key the caller's tenant uses now", async () => {
    expect(await sealedWithCurrentKey(block("0123456789abcdef"))).toBe(true)
    expect(getMock).toHaveBeenCalledWith("t1")
  })

  it("refuses a block sealed with a key the tenant replaced", async () => {
    expect(await sealedWithCurrentKey(block("fedcba9876543210"))).toBe(false)
  })

  it("refuses a block sealed with an earlier key the tenant still keeps wrapped", async () => {
    getMock.mockResolvedValue({
      ...keyOf("0123456789abcdef"),
      previousKeys: [{ fingerprint: "fedcba9876543210", wrappedKey: "A".repeat(80) }],
    })
    expect(await sealedWithCurrentKey(block("fedcba9876543210"))).toBe(false)
  })

  it("refuses any block for a tenant without a key", async () => {
    getMock.mockResolvedValue(null)
    expect(await sealedWithCurrentKey(block("0123456789abcdef"))).toBe(false)
  })

  it("refuses what is not a block, without reading the key", async () => {
    expect(await sealedWithCurrentKey("<!-- hello -->")).toBe(false)
    expect(getMock).not.toHaveBeenCalled()
  })
})

describe("keyChangedResponse", () => {
  it("is a 409 a browser can tell from an edit conflict", async () => {
    const res = keyChangedResponse()
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: "key_changed" })
  })
})
