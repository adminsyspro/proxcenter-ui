import { beforeEach, describe, expect, it, vi } from "vitest"

import { callRoute, readJson } from "@/__tests__/setup/route-test"

const h = vi.hoisted(() => ({ findUnique: vi.fn(), getVM: vi.fn(), listDisks: vi.fn() }))

vi.mock("@/lib/tenant", () => ({ getSessionPrisma: vi.fn(async () => ({ connection: { findUnique: h.findUnique } })) }))
vi.mock("@/lib/rbac", () => ({ checkPermission: vi.fn(async () => null), PERMISSIONS: { CONNECTION_VIEW: "connection.view" } }))
vi.mock("@/lib/crypto/secret", () => ({ decryptSecret: vi.fn(() => "admin:pw") }))
vi.mock("@/lib/nutanix/client", () => ({ NutanixClient: class { getVM = h.getVM; listDisks = h.listDisks } }))

import { GET } from "./route"

const UUID = "0b1c2d3e-0000-4000-8000-000000000001"

beforeEach(() => {
  h.findUnique.mockReset().mockResolvedValue({ id: "c1", name: "prism", baseUrl: "https://prism.example:9440", apiTokenEnc: "enc", insecureTLS: true, type: "nutanix" })
  h.getVM.mockReset().mockResolvedValue({ uuid: UUID, name: "web", numCpus: 2, memoryMB: 1024, powerState: "ON", nics: [] })
  h.listDisks.mockReset().mockResolvedValue([])
})

describe("GET /api/v1/nutanix/[id]/vms/[vmid]", () => {
  it("answers a VM by its uuid", async () => {
    const res = await callRoute(GET, { params: { id: "c1", vmid: UUID } })
    expect(res.status).toBe(200)
    expect((await readJson<any>(res)).data).toMatchObject({ vmid: UUID, name: "web", status: "running" })
  })

  it("refuses a reference that is not a VM id, before Prism is asked", async () => {
    for (const vmid of ["../clusters/list", "..", "a?b=1", "a#b"]) {
      expect((await callRoute(GET, { params: { id: "c1", vmid } })).status).toBe(400)
    }
    expect(h.getVM).not.toHaveBeenCalled()
  })
})
