/**
 * POST .../storage/[storage]/download-url: the tenant write guard must see the
 * TARGET FILENAME (#894 allowUploads), so the body is parsed before the guard
 * runs and a guard refusal short-circuits before any PVE call.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts:
// pass-through so this file keeps testing the handler, as for a session caller.
vi.mock("@/lib/api-tokens/routeGuard", () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { callRoute } from "@/__tests__/setup/route-test"

const { checkPermissionMock, guardMock, nameMock, getConnectionByIdMock, pveFetchMock } = vi.hoisted(() => ({
  checkPermissionMock: vi.fn(),
  guardMock: vi.fn(),
  nameMock: vi.fn(),
  getConnectionByIdMock: vi.fn(),
  pveFetchMock: vi.fn(),
}))

vi.mock("@/lib/rbac", () => ({
  // Storage-scope helpers (#921): the id builder is the real shape, the
  // perimeter is unrestricted unless a test overrides it.
  buildStorageResourceId: (id: string, storage: string) => `${id}:${storage}`,
  getRequestStorageGrantPerimeter: async () => null,
  filterStoragesByGrant: (items: any[], p: any, of: (i: any) => string) => (p?.restricted ? items.filter((i: any) => p.storages.has(of(i))) : items),
  checkPermission: (...a: any[]) => checkPermissionMock(...a),
  PERMISSIONS: { CONNECTION_VIEW: "connection.view", STORAGE_UPLOAD: "storage.upload" },
}))
vi.mock("@/lib/vdc/scope", () => ({
  guardTenantStorageWrite: (...a: any[]) => guardMock(...a),
  tenantUploadFilename: (...a: any[]) => nameMock(...a),
}))
vi.mock("@/lib/connections/getConnection", () => ({
  getConnectionById: (...a: any[]) => getConnectionByIdMock(...a),
}))
vi.mock("@/lib/proxmox/client", () => ({
  pveFetch: (...a: any[]) => pveFetchMock(...a),
}))
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }))
// A provider session: the vDC tenant refusal is covered by downloadUrlTokenScope.test.ts.
vi.mock("@/lib/auth/principal", () => ({
  getPrincipal: async () => ({ ok: true, principal: { kind: "session", userId: "u1", tenantId: "default", connectionIds: null } }),
}))
vi.mock("@/lib/tenant/infraScope", () => ({ getTenantInfrastructureScope: async () => ({ kind: "provider" }) }))

import { POST } from "./route"

const PARAMS = { id: "conn-1", node: "pve1", storage: "isolib" }
const BODY = { url: "https://example.org/x.iso", content: "iso", filename: "custom-acme-x.iso" }

beforeEach(() => {
  checkPermissionMock.mockReset().mockResolvedValue(null)
  guardMock.mockReset().mockResolvedValue(null)
  nameMock.mockReset().mockImplementation(async (_c: string, _s: string, f: string) => f)
  getConnectionByIdMock.mockReset().mockResolvedValue({ id: "conn-1" })
  pveFetchMock.mockReset().mockImplementation(async (_conn, path) => {
    if (path.startsWith('/access/permissions?')) {
      const key = new URLSearchParams(path.split('?')[1]).get('path')!
      return { [key]: { 'Sys.AccessNetwork': 1, 'Datastore.AllocateTemplate': 1 } }
    }
    return "UPID:pve1:download"
  })
})

describe("POST download-url: RBAC (#920)", () => {
  it("gates the download on storage.upload for the connection", async () => {
    const res = await callRoute(POST, { method: "POST", params: PARAMS, body: BODY })
    expect(res.status).toBe(200)
    expect(checkPermissionMock).toHaveBeenCalledWith("storage.upload", "storage", "conn-1:isolib")
  })

  it("403s without storage.upload and never reaches PVE", async () => {
    checkPermissionMock.mockResolvedValue(new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }))
    const res = await callRoute(POST, { method: "POST", params: PARAMS, body: BODY })
    expect(res.status).toBe(403)
    expect(guardMock).not.toHaveBeenCalled()
    expect(pveFetchMock).not.toHaveBeenCalled()
  })
})

describe("POST download-url: what the node is told to verify", () => {
  const sentToPve = () => new URLSearchParams(pveFetchMock.mock.calls.find(([, path]) => path.endsWith('/download-url'))?.[2].body.toString())
  const DIGEST = "ab".repeat(32)

  it("has the node verify the server certificate by default, and sends no checksum when none is given", async () => {
    const res = await callRoute(POST, { method: "POST", params: PARAMS, body: BODY })
    expect(res.status).toBe(200)
    expect(sentToPve().get("verify-certificates")).toBe("1")
    expect(sentToPve().has("checksum")).toBe(false)
  })

  it.each([[0], ["false"], [null], [undefined], [true]])("keeps the verification on for verifyCertificates = %j", async (value) => {
    await callRoute(POST, { method: "POST", params: PARAMS, body: { ...BODY, verifyCertificates: value } })
    expect(sentToPve().get("verify-certificates")).toBe("1")
  })

  it("turns the verification off only on an explicit false", async () => {
    await callRoute(POST, { method: "POST", params: PARAMS, body: { ...BODY, verifyCertificates: false } })
    expect(sentToPve().get("verify-certificates")).toBe("0")
  })

  it("hands a checksum to Proxmox, lower-cased, with its algorithm", async () => {
    const res = await callRoute(POST, { method: "POST", params: PARAMS, body: { ...BODY, checksum: DIGEST.toUpperCase(), checksumAlgorithm: "SHA256" } })
    expect(res.status).toBe(200)
    expect(sentToPve().get("checksum")).toBe(DIGEST)
    expect(sentToPve().get("checksum-algorithm")).toBe("sha256")
  })

  it.each([
    ["a checksum without an algorithm", { checksum: DIGEST }],
    ["an algorithm without a checksum", { checksumAlgorithm: "sha256" }],
    ["a digest of the wrong length", { checksum: DIGEST, checksumAlgorithm: "sha512" }],
    ["a weak algorithm", { checksum: "d41d8cd98f00b204e9800998ecf8427e", checksumAlgorithm: "md5" }],
    ["a digest that is not hexadecimal", { checksum: "z".repeat(64), checksumAlgorithm: "sha256" }],
    ["an extra parameter smuggled in the digest", { checksum: `${DIGEST}&verify-certificates=0`, checksumAlgorithm: "sha256" }],
  ])("400s on %s and never reaches PVE", async (_label, extra) => {
    const res = await callRoute(POST, { method: "POST", params: PARAMS, body: { ...BODY, ...extra } })
    expect(res.status).toBe(400)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })
})

describe("POST download-url: tenant write guard sees the filename", () => {
  it("passes the target filename and content type to guardTenantStorageWrite and proceeds when allowed", async () => {
    const res = await callRoute(POST, { method: "POST", params: PARAMS, body: BODY })
    expect(res.status).toBe(200)
    expect(guardMock).toHaveBeenCalledWith("conn-1", "isolib", { filename: "custom-acme-x.iso", content: "iso" })
    expect(pveFetchMock).toHaveBeenCalledTimes(4)
  })

  it("the name namespaced by tenantUploadFilename is what the guard judges and what PVE receives", async () => {
    nameMock.mockResolvedValue("custom-acme-x.iso")
    const res = await callRoute(POST, { method: "POST", params: PARAMS, body: { ...BODY, filename: "x.iso" } })
    expect(res.status).toBe(200)
    expect(nameMock).toHaveBeenCalledWith("conn-1", "isolib", "x.iso")
    expect(guardMock).toHaveBeenCalledWith("conn-1", "isolib", { filename: "custom-acme-x.iso", content: "iso" })
    // The PVE call carries the namespaced filename, never the raw one
    // (the source URL still ends in x.iso, so match the filename field only).
    const sent = pveFetchMock.mock.calls.find(([, path]) => path.endsWith('/download-url'))?.[2].body.toString()
    expect(sent).toMatch(/filename=custom-acme-x\.iso|"filename":"custom-acme-x\.iso"/)
    expect(sent).not.toMatch(/filename=x\.iso|"filename":"x\.iso"/)
  })

  it("returns the guard refusal and never reaches PVE", async () => {
    guardMock.mockResolvedValue(new Response(JSON.stringify({ error: "This storage is a read-only ISO library" }), { status: 403 }))
    const res = await callRoute(POST, { method: "POST", params: PARAMS, body: BODY })
    expect(res.status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it("400s on an incomplete body before consulting the guard", async () => {
    const res = await callRoute(POST, { method: "POST", params: PARAMS, body: { url: "https://x", content: "iso" } })
    expect(res.status).toBe(400)
    expect(guardMock).not.toHaveBeenCalled()
  })
})

 it("returns an actionable HTTP 403 before a PVEAdmin token can download", async () => {
   pveFetchMock.mockImplementation(async (_conn, path) => {
     const key = new URLSearchParams(path.split('?')[1]).get('path')!
     return { [key]: { 'Sys.Audit': 1, 'Datastore.AllocateTemplate': 1 } }
   })
   const res = await callRoute(POST, { method: "POST", params: PARAMS, body: BODY })
   expect(res.status).toBe(403)
   expect((await res.json()).error).toContain('Sys.AccessNetwork on /nodes/pve1')
   expect(pveFetchMock.mock.calls.some(([, , opts]) => opts?.method)).toBe(false)
 })
