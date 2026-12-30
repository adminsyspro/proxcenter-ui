import { beforeEach, describe, expect, it, vi } from "vitest"

import { callRoute } from "@/__tests__/setup/route-test"

// POST /api/v1/connections, certificate trust (roadmap#226): a verified PVE/PBS
// connection is saved only once the system authorities vouch for the server
// or the operator confirmed its certificate; until then nothing is sent.

const { connectionCreateMock, establishMock, pveFetchMock, pbsFetchMock, captureMock, FakeConfirmationRequired, FakeProbeError } = vi.hoisted(() => {
  class FakeConfirmationRequired extends Error {
    readonly code = "tls_confirmation_required"
    constructor(readonly view: unknown) { super("confirm") }
  }
  class FakeProbeError extends Error {}
  return {
    connectionCreateMock: vi.fn(),
    establishMock: vi.fn(),
    pveFetchMock: vi.fn(),
    pbsFetchMock: vi.fn(),
    captureMock: vi.fn(),
    FakeConfirmationRequired,
    FakeProbeError,
  }
})

vi.mock("@/lib/tenant", () => ({
  getSessionPrisma: async () => ({ connection: { create: connectionCreateMock } }),
  getCurrentTenantId: async () => "default",
  DEFAULT_TENANT_ID: "default",
}))
vi.mock("@/lib/tenant/infraScope", () => ({ getTenantInfrastructureScope: vi.fn(), inventoryConnectionPlan: vi.fn(), maskingScope: () => null }))
vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    connection: { findMany: vi.fn().mockResolvedValue([]) },
    tenant: { findUnique: vi.fn() },
    $transaction: async (cb: any) => cb({ connection: { create: connectionCreateMock }, providerConnection: { create: vi.fn() } }),
  },
}))
vi.mock("@/lib/rbac", () => ({ checkPermission: async () => null, PERMISSIONS: { CONNECTION_VIEW: "v", CONNECTION_MANAGE: "m" } }))
vi.mock("@/lib/crypto/secret", () => ({ encryptSecret: (s: string) => `enc:${s}` }))
vi.mock("@/lib/proxmox/client", () => ({ pveFetch: pveFetchMock }))
vi.mock("@/lib/proxmox/pbs-client", () => ({ pbsFetch: pbsFetchMock }))
vi.mock("@/lib/orchestrator/client", () => ({ orchestratorFetch: vi.fn().mockResolvedValue({}) }))
vi.mock("@/lib/proxmox/discoverNodeIps", () => ({ discoverNodeIps: vi.fn().mockResolvedValue(undefined) }))
vi.mock("@/lib/proxmox/pbsFingerprint", () => ({ captureFingerprint: captureMock }))
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }))
vi.mock("@/lib/proxmox/tlsCapture", () => ({ TlsProbeError: FakeProbeError }))
vi.mock("@/lib/connections/tlsTrustService", () => ({
  establishTrust: establishMock,
  TlsConfirmationRequired: FakeConfirmationRequired,
  confirmationResponseBody: (e: any) => ({ code: e.code, tls: e.view }),
  confirmingActor: async () => "admin@lab.test",
}))

import { POST } from "./route"

const CA = { kind: "cluster_ca", pem: "PEM", fingerprint: "CA:FP", checkName: false }
const PBS_PIN = { kind: "certificate", pem: "PEM", fingerprint: "PB:FP", checkName: true }

const body = (over: Record<string, unknown> = {}) => ({
  name: "pve", type: "pve", baseUrl: "https://10.0.0.1:8006", apiToken: "root@pam!t=secret", ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  connectionCreateMock.mockImplementation(async ({ data }: any) => ({ id: "c-new", type: data.type, name: data.name }))
  pveFetchMock.mockResolvedValue([])
  pbsFetchMock.mockResolvedValue({})
  captureMock.mockResolvedValue("CAPTURED")
})

describe("POST /api/v1/connections, certificate trust", () => {
  it("answers 409 with what the window shows, and saves nothing, until the certificate is confirmed", async () => {
    establishMock.mockRejectedValue(new FakeConfirmationRequired({ address: "https://10.0.0.1:8006" }))
    const res = await callRoute(POST, { body: body() })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: "tls_confirmation_required", tls: { address: "https://10.0.0.1:8006" } })
    expect(pveFetchMock).not.toHaveBeenCalled()
    expect(connectionCreateMock).not.toHaveBeenCalled()
  })

  it("stores the confirmed authority, who confirmed it, and talks to PVE through it", async () => {
    establishMock.mockResolvedValue(CA)
    const res = await callRoute(POST, { body: body({ tlsConfirmFingerprint: "AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB" }) })
    expect(res.status).toBe(201)
    expect(establishMock.mock.calls[0][0]).toMatchObject({ type: "pve", confirmFingerprint: "AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB:AB" })
    expect(pveFetchMock.mock.calls[0][0]).toMatchObject({ insecureDev: false, tls: CA })
    expect(connectionCreateMock.mock.calls[0][0].data).toMatchObject({
      insecureTLS: false, tlsTrustKind: "cluster_ca", tlsTrustFingerprint: "CA:FP", tlsCheckName: false, tlsConfirmedBy: "admin@lab.test",
    })
  })

  it("keeps the system authorities when they vouch: no anchor stored", async () => {
    establishMock.mockResolvedValue(null)
    expect((await callRoute(POST, { body: body() })).status).toBe(201)
    expect(connectionCreateMock.mock.calls[0][0].data).toMatchObject({ tlsTrustKind: null, tlsConfirmedBy: null })
  })

  it("a PBS keeps the confirmed certificate as its fingerprint, no second unverified read", async () => {
    establishMock.mockResolvedValue(PBS_PIN)
    const res = await callRoute(POST, { body: body({ type: "pbs", baseUrl: "https://10.0.0.2:8007", apiToken: "root@pam!t:s" }) })
    expect(res.status).toBe(201)
    expect(captureMock).not.toHaveBeenCalled()
    expect(connectionCreateMock.mock.calls[0][0].data).toMatchObject({ fingerprint: "PB:FP", tlsTrustKind: "certificate" })
  })

  it("refuses a confirmed fingerprint that is not one (schema)", async () => {
    const res = await callRoute(POST, { body: body({ tlsConfirmFingerprint: "AA:BB" }) })
    expect(res.status).toBe(400)
    expect(establishMock).not.toHaveBeenCalled()
  })

  it("an unreachable server is a 400 with the reason", async () => {
    establishMock.mockRejectedValue(new FakeProbeError("Unable to reach 10.0.0.1:8006"))
    const res = await callRoute(POST, { body: body() })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/Unable to reach/)
  })

  it("an unverified connection reads nothing up front (legacy behaviour kept)", async () => {
    const res = await callRoute(POST, { body: body({ insecureTLS: true }) })
    expect(res.status).toBe(201)
    expect(establishMock).not.toHaveBeenCalled()
    expect(pveFetchMock.mock.calls[0][0]).toMatchObject({ insecureDev: true, tls: null })
  })

  it("a verified PVE/PBS connection without token is refused before any probe", async () => {
    const res = await callRoute(POST, { body: body({ apiToken: undefined }) })
    expect(res.status).toBe(400)
    expect(establishMock).not.toHaveBeenCalled()
  })
})
