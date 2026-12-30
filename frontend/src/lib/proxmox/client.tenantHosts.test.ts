/**
 * A vDC tenant neither chooses nor reads its hosts. Every error Proxmox
 * answers is worded `PVE <code> /nodes/<host>/...: <text>`, and hundreds of
 * routes hand that text to the caller as is, so the names are removed where
 * the error is made.
 */
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// A plain function, not a vi.fn: vitest fails a test whose mock rejected,
// even when the code under test caught the rejection.
const m = vi.hoisted(() => ({ hostNames: async (): Promise<string[] | null> => null }))

vi.mock("../connections/getConnection", () => ({ invalidateConnectionCache: vi.fn() }))
vi.mock("../vdc/hostNames", async importOriginal => ({
  ...(await importOriginal<typeof import("../vdc/hostNames")>()),
  tenantHostNamesOrNull: () => m.hostNames(),
}))
vi.mock("@/lib/tenant", () => ({ getCurrentTenantId: vi.fn(), DEFAULT_TENANT_ID: "default" }))
vi.mock("@/lib/tenant/infraScope", () => ({ getTenantInfrastructureScope: vi.fn() }))

import { pveFetch, PveApplicationError } from "./client"

describe("pveFetch, the error a vDC tenant reads", () => {
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    const { createServer } = await import("node:http")
    server = createServer((_req, res) => {
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end("VM 124 is locked on node 'pve2'")
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  beforeEach(() => { m.hostNames = async () => null })

  const failing = () =>
    pveFetch({ baseUrl, apiToken: "root@pam!vitest=secret" }, "/nodes/pve2/qemu/124/status/current")
      .then(() => null)
      .catch((e: unknown) => e) as Promise<PveApplicationError>

  it("names no host of the tenant's clusters, in the path or in what Proxmox wrote", async () => {
    m.hostNames = async () => ["pve1", "pve2"]

    const err = await failing()

    expect(err).toBeInstanceOf(PveApplicationError)
    expect(err.statusCode).toBe(500)
    expect(err.message).toBe("PVE 500 /nodes/(host)/qemu/124/status/current: VM 124 is locked on node '(host)'")
  })

  it("keeps the whole text for the provider and for an MSP tenant", async () => {
    expect((await failing()).message).toBe("PVE 500 /nodes/pve2/qemu/124/status/current: VM 124 is locked on node 'pve2'")
  })

  it("keeps the whole text when the caller cannot be told, rather than fail the request twice", async () => {
    m.hostNames = async () => { throw new Error("outside a request") }

    expect((await failing()).message).toBe("PVE 500 /nodes/pve2/qemu/124/status/current: VM 124 is locked on node 'pve2'")
  })
})
