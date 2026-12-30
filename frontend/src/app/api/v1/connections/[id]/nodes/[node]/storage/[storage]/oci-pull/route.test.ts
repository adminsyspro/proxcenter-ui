/**
 * POST .../storage/[storage]/oci-pull and GET .../oci-tags (Proxmox VE 9.1):
 * judged on the storage, refused to a vDC tenant before any PVE call, the
 * reference checked before the node is asked anything.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts.
vi.mock("@/lib/api-tokens/routeGuard", () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { callRoute } from "@/__tests__/setup/route-test"

const h = vi.hoisted(() => ({
  checkPermission: vi.fn(),
  denyIaasTenant: vi.fn(),
  getConnectionById: vi.fn(),
  pveFetch: vi.fn(),
  audit: vi.fn(),
}))

vi.mock("@/lib/rbac", () => ({
  buildStorageResourceId: (id: string, storage: string) => `${id}:${storage}`,
  checkPermission: (...a: any[]) => h.checkPermission(...a),
  PERMISSIONS: { STORAGE_UPLOAD: "storage.upload" },
}))
vi.mock("@/lib/tenant/iaasGuard", () => ({ denyIaasTenant: () => h.denyIaasTenant() }))
vi.mock("@/lib/connections/getConnection", () => ({ getConnectionById: (...a: any[]) => h.getConnectionById(...a) }))
vi.mock("@/lib/proxmox/client", () => {
  class PveApplicationError extends Error {
    constructor(message: string, readonly statusCode: number) { super(message) }
  }
  return { pveFetch: (...a: any[]) => h.pveFetch(...a), PveApplicationError }
})
vi.mock("@/lib/audit", () => ({ audit: (...a: any[]) => h.audit(...a) }))

import { PveApplicationError } from "@/lib/proxmox/client"
import { POST } from "./route"
import { GET } from "../oci-tags/route"

const PARAMS = { id: "conn-1", node: "pve1", storage: "local" }
const forbidden = () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 })
const notFound = () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })

beforeEach(() => {
  h.checkPermission.mockReset().mockResolvedValue(null)
  h.denyIaasTenant.mockReset().mockResolvedValue(null)
  h.getConnectionById.mockReset().mockResolvedValue({ id: "conn-1" })
  h.pveFetch.mockReset().mockResolvedValue("UPID:pve1:ociregistrypull")
  h.audit.mockReset()
})

const pull = (body: any) => callRoute(POST, { method: "POST", params: PARAMS, body })
const tags = (reference?: string) =>
  callRoute(GET, { method: "GET", params: PARAMS, searchParams: reference === undefined ? {} : { reference } })

describe("POST oci-pull", () => {
  it("starts the pull on the node and audits it", async () => {
    const res = await pull({ reference: "docker.io/library/nginx:latest", filename: "web" })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, data: "UPID:pve1:ociregistrypull" })
    expect(h.checkPermission).toHaveBeenCalledWith("storage.upload", "storage", "conn-1:local")
    const [, path, opts] = h.pveFetch.mock.calls[0]
    expect(path).toBe("/nodes/pve1/storage/local/oci-registry-pull")
    expect(Object.fromEntries(opts.body)).toEqual({ reference: "docker.io/library/nginx:latest", filename: "web" })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "import",
      resourceId: "local",
      details: expect.objectContaining({ reference: "docker.io/library/nginx:latest", operation: "oci-pull" }),
    }))
  })

  it("lets Proxmox name the file when none is given", async () => {
    await pull({ reference: "nginx:1.27" })
    expect(Object.fromEntries(h.pveFetch.mock.calls[0][2].body)).toEqual({ reference: "nginx:1.27" })
  })

  it("403s without storage.upload and never reaches PVE", async () => {
    h.checkPermission.mockResolvedValue(forbidden())
    const res = await pull({ reference: "nginx:latest" })
    expect(res.status).toBe(403)
    expect(h.denyIaasTenant).not.toHaveBeenCalled()
    expect(h.pveFetch).not.toHaveBeenCalled()
  })

  it("404s for a vDC tenant and never reaches PVE", async () => {
    h.denyIaasTenant.mockResolvedValue(notFound())
    const res = await pull({ reference: "nginx:latest" })
    expect(res.status).toBe(404)
    expect(h.pveFetch).not.toHaveBeenCalled()
  })

  it.each([
    [{}],
    [{ reference: "nginx" }],
    [{ reference: "Nginx:latest" }],
    [{ reference: 42 }],
    [{ reference: "nginx:latest", filename: "../../etc/x" }],
    [null],
  ])("400s on %j before any PVE call", async body => {
    const res = await pull(body)
    expect(res.status).toBe(400)
    expect(h.pveFetch).not.toHaveBeenCalled()
  })

  it("answers 501 with the Proxmox VE release a node lacks", async () => {
    h.pveFetch.mockRejectedValueOnce(new (PveApplicationError as any)("PVE 501: not implemented", 501))
    const res = await pull({ reference: "nginx:latest" })
    expect(res.status).toBe(501)
    expect((await res.json()).error).toContain("Proxmox VE 9.1")
    // withAudit still records the failed request; the pull itself is not audited as done.
    expect(h.audit).not.toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ operation: "oci-pull" }) }))
  })

  it("answers 403 when the Proxmox token lacks a privilege, 500 otherwise", async () => {
    h.pveFetch.mockRejectedValueOnce(new (PveApplicationError as any)("PVE 403: Permission check failed", 403))
    expect((await pull({ reference: "nginx:latest" })).status).toBe(403)
    h.pveFetch.mockRejectedValueOnce(new Error("registry unreachable"))
    const res = await pull({ reference: "nginx:latest" })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe("registry unreachable")
  })
})

describe("GET oci-tags", () => {
  it("lists the tags the node reads from the registry", async () => {
    h.pveFetch.mockResolvedValueOnce(["latest", "1.27"])
    const res = await tags("registry.example.com:5000/team/app")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: ["latest", "1.27"] })
    expect(h.checkPermission).toHaveBeenCalledWith("storage.upload", "storage", "conn-1:local")
    expect(h.pveFetch).toHaveBeenCalledWith({ id: "conn-1" }, "/nodes/pve1/query-oci-repo-tags?reference=registry.example.com%3A5000%2Fteam%2Fapp")
  })

  it("403s without storage.upload, 404s for a vDC tenant, never reaching PVE", async () => {
    h.checkPermission.mockResolvedValueOnce(forbidden())
    expect((await tags("nginx")).status).toBe(403)
    h.denyIaasTenant.mockResolvedValueOnce(notFound())
    expect((await tags("nginx")).status).toBe(404)
    expect(h.pveFetch).not.toHaveBeenCalled()
  })

  it.each([undefined, "", "nginx:latest", "Bad Repo"])("400s on reference %j", async reference => {
    const res = await tags(reference)
    expect(res.status).toBe(400)
    expect(h.pveFetch).not.toHaveBeenCalled()
  })

  it("answers 501 on a node older than Proxmox VE 9.1", async () => {
    h.pveFetch.mockRejectedValueOnce(new (PveApplicationError as any)("PVE 501", 501))
    const res = await tags("nginx")
    expect(res.status).toBe(501)
    expect((await res.json()).error).toContain("Proxmox VE 9.1")
  })

  it("answers 502 with the reason when the node fails the lookup", async () => {
    h.pveFetch.mockRejectedValueOnce(new (PveApplicationError as any)('PVE 500 /x: {"message":"skopeo failed"}', 500))
    const res = await tags("nginx")
    expect(res.status).toBe(502)
    expect((await res.json()).error).toBe("Node 'pve1' could not list the tags of 'nginx'; type the tag to pull the image: skopeo failed")
  })

  it("answers 500 on any other failure", async () => {
    h.pveFetch.mockRejectedValueOnce(new Error("timeout"))
    expect((await tags("nginx")).status).toBe(500)
  })
})
