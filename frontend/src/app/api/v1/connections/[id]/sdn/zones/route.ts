import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { keepOwnVnets, keepZonesOf, sdnOwnVnets } from "@/lib/vdc/sdnReadScope"
import { iaasSdnZoneView } from "@/lib/connections/iaasView"
import { withAudit } from "@/lib/audit/withAudit"
import { SdnManagedError } from "@/lib/sdn/errors"
import { managedMessage, managedZones } from "@/lib/sdn/managed"
import { buildZoneParams, parseZoneId } from "@/lib/sdn/zones"
import { readJsonObject, sdnErrorResponse, sdnWriteGate } from "@/lib/sdn/writeGuard"

export const runtime = "nodejs"

// GET /api/v1/connections/{id}/sdn/zones
// Returns SDN zones (pending=1 so callers see both applied and staged state).
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await ctx.params

    const permError = await checkPermission(PERMISSIONS.CONNECTION_VIEW, "connection", id)
    if (permError) return permError

    const conn = await getConnectionById(id)
    if (!conn) return NextResponse.json({ error: "Connection not found" }, { status: 404 })

    const zones = (await pveFetch<any[]>(conn, "/cluster/sdn/zones?pending=1")) ?? []

    // A vDC tenant only sees the zones that hold its own VNets (roadmap#81).
    const own = await sdnOwnVnets(id)
    if (!own) {
      // The zones a vDC, a VLAN pool or a shared EVPN zone owns are shown
      // read-only, with where to change them (#1491). Best effort: the list
      // stays readable if the database is not.
      const managed = await managedZones(id).catch(() => new Map())
      return NextResponse.json({
        data: { zones: zones.map((z) => (managed.has(z?.zone) ? { ...z, managedBy: managed.get(z.zone) } : z)) },
      })
    }
    const vnets = keepOwnVnets((await pveFetch<any[]>(conn, "/cluster/sdn/vnets?pending=1")) ?? [], own)
    // Nor the peer addresses of those zones (lib/connections/iaasView).
    return NextResponse.json({ data: { zones: keepZonesOf(zones, vnets).map(z => iaasSdnZoneView(z)) } })
  } catch (e: any) {
    console.error("Error fetching SDN zones:", e)
    return NextResponse.json({ error: e?.message || String(e) }, { status: 502 })
  }
}

// POST /api/v1/connections/{id}/sdn/zones
// Stages a Simple, VLAN or VXLAN zone; it reaches the nodes on the next apply.
async function postHandler(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response

    const body = await readJsonObject(req)
    const zone = parseZoneId(body.zone)
    const managed = (await managedZones(id)).get(zone)
    if (managed) throw new SdnManagedError(managedMessage("zone", zone, managed))
    const params = buildZoneParams(body, "create")

    await pveFetch(gate.conn, "/cluster/sdn/zones", { method: "POST", body: params })
    return NextResponse.json({ data: { zone } }, { status: 201 })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}

export const POST = withAudit(
  { category: "sdn", resourceType: "sdn_zone", resourceBodyField: "zone" },
  postHandler,
)
