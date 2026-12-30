import { beforeEach, describe, expect, it, vi } from "vitest"

import { callRoute } from "@/__tests__/setup/route-test"

const {
  checkPermissionMock,
  guestPerimeterAllowsMock,
  getConnectionByIdMock,
  pveFetchMock,
  getCurrentTenantIdMock,
  getTenantInfrastructureScopeMock,
  maskingScopeMock,
  connectionFindUniqueMock,
  vdcVnetFindManyMock,
  vdcSharedBridgeFindManyMock,
  vdcVlanPoolFindManyMock,
  resolveScopeTenantMock,
  scopeTenantInfrastructureMock,
} = vi.hoisted(() => ({
  resolveScopeTenantMock: vi.fn(),
  scopeTenantInfrastructureMock: vi.fn(),
  vdcVlanPoolFindManyMock: vi.fn(),
  checkPermissionMock: vi.fn(),
  guestPerimeterAllowsMock: vi.fn(),
  getConnectionByIdMock: vi.fn(),
  pveFetchMock: vi.fn(),
  getCurrentTenantIdMock: vi.fn(),
  getTenantInfrastructureScopeMock: vi.fn(),
  maskingScopeMock: vi.fn(),
  connectionFindUniqueMock: vi.fn(),
  vdcVnetFindManyMock: vi.fn(),
  vdcSharedBridgeFindManyMock: vi.fn(),
}))

vi.mock("@/lib/rbac", () => ({
  checkPermission: (...a: any[]) => checkPermissionMock(...a),
  guestPerimeterAllows: (...a: any[]) => guestPerimeterAllowsMock(...a),
  buildNodeResourceId: (id: string, node: string) => `${id}/${node}`,
  PERMISSIONS: { CONNECTION_VIEW: "connection.view", ADMIN_SETTINGS_VIEW: "admin.settings.view" },
}))
vi.mock("@/lib/connections/getConnection", () => ({
  getConnectionById: (...a: any[]) => getConnectionByIdMock(...a),
}))
vi.mock("@/lib/proxmox/client", () => ({
  pveFetch: (...a: any[]) => pveFetchMock(...a),
}))
vi.mock("@/lib/tenant", () => ({
  getCurrentTenantId: (...a: any[]) => getCurrentTenantIdMock(...a),
}))
vi.mock("@/lib/tenant/infraScope", () => ({
  getTenantInfrastructureScope: (...a: any[]) => getTenantInfrastructureScopeMock(...a),
  maskingScope: (...a: any[]) => maskingScopeMock(...a),
}))
vi.mock("@/lib/vdc/providerTarget", () => ({
  resolveScopeTenant: (...a: any[]) => resolveScopeTenantMock(...a),
  scopeTenantInfrastructure: (...a: any[]) => scopeTenantInfrastructureMock(...a),
}))
vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    connection: { findUnique: (...a: any[]) => connectionFindUniqueMock(...a) },
    vdcVnet: { findMany: (...a: any[]) => vdcVnetFindManyMock(...a) },
    vdcSharedBridge: { findMany: (...a: any[]) => vdcSharedBridgeFindManyMock(...a) },
    vdcVlanPool: { findMany: (...a: any[]) => vdcVlanPoolFindManyMock(...a) },
  },
}))

const PARAMS = { id: "conn-1" }
const QUERY = { node: "pve1" }

beforeEach(() => {
  checkPermissionMock.mockReset().mockResolvedValue(null)
  // Flat-scoped fallback off by default: the denial path stays the denial path.
  guestPerimeterAllowsMock.mockReset().mockResolvedValue(false)
  getConnectionByIdMock.mockReset().mockResolvedValue({ id: "c", baseUrl: "https://x:8006", apiToken: "t" })
  pveFetchMock.mockReset().mockImplementation((_conn: any, path: string) => {
    if (path.endsWith("/network")) {
      return Promise.resolve([{ iface: "vmbr0", type: "bridge", bridge_ports: "nic0" }])
    }
    if (path === "/cluster/sdn/vnets") return Promise.resolve([])
    return Promise.resolve([])
  })
  getCurrentTenantIdMock.mockReset().mockResolvedValue("provider-tenant")
  getTenantInfrastructureScopeMock.mockReset().mockResolvedValue({ kind: "provider" })
  // provider: no vDC masking, so the route takes the full-cluster branch.
  maskingScopeMock.mockReset().mockReturnValue(null)
  resolveScopeTenantMock.mockReset().mockImplementation(async (_req: any, _id: any, current: () => Promise<string>) => ({ ok: true, tenantId: await current(), target: null }))
  scopeTenantInfrastructureMock.mockReset().mockImplementation(async (st: any) => getTenantInfrastructureScopeMock(st.tenantId))
  connectionFindUniqueMock.mockReset().mockResolvedValue({ tenantId: "provider-tenant" })
  vdcVnetFindManyMock.mockReset().mockResolvedValue([])
  vdcSharedBridgeFindManyMock.mockReset().mockResolvedValue([])
  vdcVlanPoolFindManyMock.mockReset().mockResolvedValue([])
})

describe("GET /api/v1/connections/[id]/network-choices", () => {
  it("returns the cluster bridges when the caller holds connection.view", async () => {
    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const res = await callRoute(GET, { params: PARAMS, searchParams: QUERY })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.data).toEqual([{ kind: "bridge", name: "vmbr0", type: "bridge", vlanAware: false, trunkVlans: [] }])
    // Permission granted, so the guest-derived fallback is never consulted.
    expect(guestPerimeterAllowsMock).not.toHaveBeenCalled()
  })

  // #1194: the wizard checks the NIC MTU against the bridge's declared MTU.
  it("passes on the MTU a bridge declares", async () => {
    pveFetchMock.mockImplementation((_conn: any, path: string) =>
      Promise.resolve(path.endsWith("/network") ? [{ iface: "vmbr0", type: "bridge", bridge_ports: "nic0", mtu: "9000" }] : []))

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const json = await (await callRoute(GET, { params: PARAMS, searchParams: QUERY })).json()

    expect(json.data).toEqual([{ kind: "bridge", name: "vmbr0", type: "bridge", mtu: 9000, vlanAware: false, trunkVlans: [] }])
  })

  // A Kubernetes node on a bridge with neither port nor address never answers SSH.
  it("describes each bridge: its address, its comment, and whether it leaves the host", async () => {
    pveFetchMock.mockImplementation((_conn: any, path: string) =>
      Promise.resolve(path.endsWith("/network") ? [
        { iface: "vmbr0", type: "bridge", bridge_ports: "nic0", cidr: "10.42.0.102/24", comments: "LAN\n" },
        { iface: "vmbr1", type: "OVSBridge", comments: "internal OVS bridge\n" },
        { iface: "vmbr2", type: "OVSBridge", ovs_ports: "int0" },
        { iface: "vmbr3", type: "bridge", cidr6: "fd00::1/64" },
        { iface: "vmbr4", type: "bridge" },
        { iface: "vmbr4.100", type: "vlan", "vlan-raw-device": "vmbr4", cidr: "192.168.100.1/24" },
      ] : []))

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const json = await (await callRoute(GET, { params: PARAMS, searchParams: QUERY })).json()
    const bridges = Object.fromEntries(json.data.filter((c: any) => c.kind === "bridge").map((c: any) => [c.name, c]))

    expect(bridges.vmbr0).toMatchObject({ cidr: "10.42.0.102/24", comments: "LAN" })
    expect(bridges.vmbr0.isolated).toBeUndefined()
    expect(bridges.vmbr1).toMatchObject({ comments: "internal OVS bridge", isolated: true })
    expect(bridges.vmbr1.cidr).toBeUndefined()
    expect(bridges.vmbr2.isolated).toBeUndefined()
    expect(bridges.vmbr3).toMatchObject({ cidr: "fd00::1/64" })
    expect(bridges.vmbr3.isolated).toBeUndefined()
    // The host reaches it through a VLAN interface of its own.
    expect(bridges.vmbr4.isolated).toBeUndefined()
  })

  it("returns the RBAC denial without calling PVE when no guest opens the perimeter", async () => {
    checkPermissionMock.mockResolvedValue(Response.json({ error: "forbidden" }, { status: 403 }))

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const res = await callRoute(GET, { params: PARAMS, searchParams: QUERY })

    expect(res.status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  // Issue #262: a pool-scoped user matches no node resource, so the Network tab
  // of the creation wizard needs the guest-derived fallback to answer.
  it("serves a flat-scoped caller whose guests live on this cluster", async () => {
    checkPermissionMock.mockResolvedValue(Response.json({ error: "forbidden" }, { status: 403 }))
    guestPerimeterAllowsMock.mockResolvedValue(true)

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const res = await callRoute(GET, { params: PARAMS, searchParams: QUERY })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.data).toEqual([{ kind: "bridge", name: "vmbr0", type: "bridge", vlanAware: false, trunkVlans: [] }])
    expect(guestPerimeterAllowsMock).toHaveBeenCalledWith("conn-1", "connection.view")
  })
})

describe("GET /api/v1/connections/[id]/network-choices: VLAN trunks of a bridge", () => {
  const network = [
    { iface: "vmbr0", type: "bridge" },
    { iface: "vmbr9", type: "bridge", bridge_vlan_aware: 1, bridge_vids: "2-4094" },
    { iface: "vmbr9.300", type: "vlan", "vlan-id": "300", "vlan-raw-device": "vmbr9" },
    { iface: "vmbr1", type: "OVSBridge" },
  ]
  const answer = (path: string) => {
    if (path.endsWith("/network")) return network
    if (path === "/cluster/sdn/zones") return [{ zone: "zv9", type: "vlan", bridge: "vmbr9" }]
    if (path === "/cluster/sdn/vnets") return [{ vnet: "dmz", zone: "zv9", tag: 200, alias: "DMZ" }]
    return []
  }

  it("tells which bridges accept trunks and lists their VLANs, vDC pools with the vDC name for the provider", async () => {
    pveFetchMock.mockImplementation((_c: any, path: string) => Promise.resolve(answer(path)))
    vdcVlanPoolFindManyMock.mockResolvedValue([{ bridge: "vmbr9", rangeStart: 100, rangeEnd: 199, vdc: { name: "Acme vDC" } }])

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const json = await (await callRoute(GET, { params: PARAMS, searchParams: QUERY })).json()
    const bridges = Object.fromEntries(json.data.filter((c: any) => c.kind === "bridge").map((c: any) => [c.name, c]))

    expect(bridges.vmbr0).toMatchObject({ vlanAware: false, trunkVlans: [] })
    expect(bridges.vmbr1).toMatchObject({ vlanAware: true })
    expect(bridges.vmbr9).toMatchObject({
      vlanAware: true,
      trunkVlans: [
        { value: "2-4094", source: "bridge" },
        { value: "300", source: "iface", label: "vmbr9.300" },
        { value: "200", source: "sdn", label: "DMZ" },
        { value: "100-199", source: "vdc", label: "Acme vDC" },
      ],
    })
    expect(vdcVlanPoolFindManyMock).toHaveBeenCalledWith(expect.objectContaining({ where: { vdc: { connectionId: "conn-1" } } }))
  })

  it("never reads the vDC pools, nor their names, for an MSP on its own cluster", async () => {
    pveFetchMock.mockImplementation((_c: any, path: string) => Promise.resolve(answer(path)))
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: "msp", connectionIds: new Set(["conn-1"]) })

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const json = await (await callRoute(GET, { params: PARAMS, searchParams: QUERY })).json()

    expect(vdcVlanPoolFindManyMock).not.toHaveBeenCalled()
    expect(json.data.find((c: any) => c.name === "vmbr9").trunkVlans.map((v: any) => v.source)).toEqual(["bridge", "iface", "sdn"])
  })

  it("never reads the vDC pools for a provider user who may not list the vDCs", async () => {
    pveFetchMock.mockImplementation((_c: any, path: string) => Promise.resolve(answer(path)))
    checkPermissionMock.mockImplementation(async (perm: string) =>
      perm === "admin.settings.view" ? Response.json({ error: "forbidden" }, { status: 403 }) : null)

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const json = await (await callRoute(GET, { params: PARAMS, searchParams: QUERY })).json()

    expect(vdcVlanPoolFindManyMock).not.toHaveBeenCalled()
    expect(json.data.find((c: any) => c.name === "vmbr9").trunkVlans.map((v: any) => v.source)).toEqual(["bridge", "iface", "sdn"])
  })

  it("still answers when the SDN zones cannot be read", async () => {
    pveFetchMock.mockImplementation((_c: any, path: string) =>
      path === "/cluster/sdn/zones" ? Promise.reject(new Error("sdn off")) : Promise.resolve(answer(path)))

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const res = await callRoute(GET, { params: PARAMS, searchParams: QUERY })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.data.find((c: any) => c.name === "vmbr9").trunkVlans.map((v: any) => v.source)).toEqual(["bridge", "iface"])
  })
})

describe("GET /api/v1/connections/[id]/network-choices: iaas tenant slice", () => {
  beforeEach(() => {
    getCurrentTenantIdMock.mockResolvedValue("t1")
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: "iaas" })
    maskingScopeMock.mockReturnValue({
      vnetsByConnection: new Map([["conn-1", new Set(["v32cf5fc", "vlan100"])]]),
      sharedBridgesByConnection: new Map([["conn-1", new Set(["vmbr1"])]]),
    })
    vdcVlanPoolFindManyMock.mockReset().mockResolvedValue([])
  })

  it("serves the vDC VNets, with the shared pool of a stretched network, and the shared bridges with their VLAN ranges", async () => {
    // First read: the subnets per VNet; second: the VNet rows of the tenant.
    vdcVnetFindManyMock.mockImplementation(async ({ select }: any) => select?.subnet
      ? [
          {
            pveName: "v32cf5fc",
            subnet: { id: "mirror-s1", cidr: "198.51.100.0/24", gateway: "198.51.100.1", dnsServers: "198.51.100.2, 198.51.100.3" },
            // Member of a stretched network (#901): the pool is the canonical subnet.
            tenantNetworkMember: { tenantNetwork: { subnet: { id: "canonical-s1" } } },
          },
          { pveName: "vlan100", subnet: { id: "s2", cidr: "192.0.2.0/24", gateway: "192.0.2.1", dnsServers: null }, tenantNetworkMember: null },
          { pveName: "orphan", subnet: null, tenantNetworkMember: null },
        ]
      : [
          { pveName: "v32cf5fc", displayName: "backbone", zoneName: "zacme", type: "vxlan", vdc: { id: "vdc-1", slug: "acme-paris", sdnZoneName: "zacme" } },
          { pveName: "vlan100", displayName: null, zoneName: "vlanvmbr0", type: "vlan", vdc: { id: "vdc-1", slug: "acme-paris", sdnZoneName: "zacme" } },
          // Not in the tenant's allow-list: never offered.
          { pveName: "hidden", displayName: "hidden", zoneName: null, type: "vxlan", vdc: { id: "vdc-1", slug: "acme-paris", sdnZoneName: "zacme" } },
        ])
    vdcSharedBridgeFindManyMock.mockResolvedValue([{ bridge: "vmbr1", label: "DMZ", vdcId: "vdc-1" }])
    vdcVlanPoolFindManyMock.mockResolvedValue([
      { bridge: "vmbr1", rangeStart: 100, rangeEnd: 199 },
      { bridge: "vmbr1", rangeStart: 300, rangeEnd: 310 },
    ])

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const res = await callRoute(GET, { params: PARAMS, searchParams: QUERY })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.data).toEqual([
      {
        kind: "vnet", name: "v32cf5fc", displayName: "backbone", vdc: "acme-paris", vdcId: "vdc-1", zone: "zacme",
        subnet: { subnetId: "canonical-s1", cidr: "198.51.100.0/24", gateway: "198.51.100.1", dnsServers: ["198.51.100.2", "198.51.100.3"] },
      },
      {
        kind: "vnet", name: "vlan100", displayName: "vlan100", vdc: "acme-paris", vdcId: "vdc-1", zone: "vlanvmbr0",
        subnet: { subnetId: "s2", cidr: "192.0.2.0/24", gateway: "192.0.2.1", dnsServers: [] },
      },
      {
        kind: "shared", name: "vmbr1", label: "DMZ", vlanRanges: [[100, 199], [300, 310]],
        // A tenant's trunks are offered inside its own pools only.
        trunkVlans: [{ value: "100-199", source: "vdc" }, { value: "300-310", source: "vdc" }],
      },
    ])
    expect(vdcVlanPoolFindManyMock).toHaveBeenCalledWith(expect.objectContaining({
      where: { vdcId: { in: ["vdc-1"] }, bridge: { in: ["vmbr1"] } },
    }))
    // The tenant slice never asks PVE for the cluster bridges.
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it("offers a shared bridge without label or pool as-is, and skips the pool query when no vDC declares the bridge", async () => {
    vdcVnetFindManyMock.mockResolvedValue([])
    vdcSharedBridgeFindManyMock.mockResolvedValue([])

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const res = await callRoute(GET, { params: PARAMS, searchParams: QUERY })
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.data).toEqual([{ kind: "shared", name: "vmbr1", label: null, vlanRanges: [], trunkVlans: [] }])
    expect(vdcVlanPoolFindManyMock).not.toHaveBeenCalled()
  })

  it("404s an MSP tenant on a connection it does not own", async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: "msp", connectionIds: new Set(["conn-9"]) })
    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const res = await callRoute(GET, { params: PARAMS, searchParams: QUERY })
    expect(res.status).toBe(404)
    expect(connectionFindUniqueMock).not.toHaveBeenCalled()
  })
})

describe("GET network-choices: provider target (roadmap#65)", () => {
  it("masks with the infrastructure scope of the target vDC", async () => {
    const target = { vdcId: "vdc-t", tenantId: "tenant-acme", connectionId: "conn-1" }
    const infra = { kind: "iaas", vdcScope: { vdcId: "vdc-t" } }
    resolveScopeTenantMock.mockResolvedValue({ ok: true, tenantId: "tenant-acme", target })
    scopeTenantInfrastructureMock.mockResolvedValue(infra)

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const res = await callRoute(GET, { params: PARAMS, searchParams: { ...QUERY, targetVdcId: "vdc-t" } })

    expect(res.status).toBe(200)
    expect(resolveScopeTenantMock.mock.calls[0]?.[1]).toBe("conn-1")
    expect(scopeTenantInfrastructureMock).toHaveBeenCalledWith({ ok: true, tenantId: "tenant-acme", target })
    expect(maskingScopeMock).toHaveBeenCalledWith(infra)
    expect(getTenantInfrastructureScopeMock).not.toHaveBeenCalled()
  })

  it("propagates the refusal of the guard without reading the cluster", async () => {
    resolveScopeTenantMock.mockResolvedValue({ ok: false, response: Response.json({ error: "nope" }, { status: 400 }) })

    const GET = (await import("./route")).GET as Parameters<typeof callRoute>[0]
    const res = await callRoute(GET, { params: PARAMS, searchParams: { ...QUERY, targetVdcId: "vdc-t" } })

    expect(res.status).toBe(400)
    expect(scopeTenantInfrastructureMock).not.toHaveBeenCalled()
    expect(pveFetchMock).not.toHaveBeenCalled()
  })
})
