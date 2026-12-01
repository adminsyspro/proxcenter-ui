import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { keepOwnVnets, sdnOwnVnets } from "@/lib/vdc/sdnReadScope"
import { withAudit } from "@/lib/audit/withAudit"
import { SdnManagedError } from "@/lib/sdn/errors"
import { managedMessage, managedVnets, managedZones, type ManagedBy } from "@/lib/sdn/managed"
import { assertZoneOpen, zoneTypeOf } from "@/lib/sdn/vnetGuard"
import { buildVnetParams, parseVnetId } from "@/lib/sdn/vnets"
import { readJsonObject, sdnErrorResponse, sdnWriteGate } from "@/lib/sdn/writeGuard"

export const runtime = "nodejs"

/** What manages each VNet for the provider: its own row, else its zone (#1491). Best effort. */
async function vnetManagers(connectionId: string): Promise<{ vnets: Map<string, ManagedBy>; zones: Map<string, ManagedBy> }> {
  try {
    const [vnets, zones] = await Promise.all([managedVnets(connectionId), managedZones(connectionId)])
    return { vnets, zones }
  } catch {
    return { vnets: new Map(), zones: new Map() }
  }
}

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
    const vnets = (await pveFetch<any[]>(conn, "/cluster/sdn/vnets?pending=1")) ?? []
    // A vDC tenant only sees the VNets of its own vDCs (roadmap#81).
    const own = await sdnOwnVnets(id)
    if (own) return NextResponse.json({ data: { vnets: keepOwnVnets(vnets, own) } })

    const managers = await vnetManagers(id)
    const annotated = vnets.map((v) => {
      const zone = v?.zone ?? v?.pending?.zone
      const by = managers.vnets.get(v?.vnet) ?? managers.zones.get(zone)
      return by ? { ...v, managedBy: by } : v
    })
    return NextResponse.json({ data: { vnets: annotated } })
  } catch (e: any) {
    console.error("Error fetching SDN vnets:", e)
    return NextResponse.json({ error: e?.message || String(e) }, { status: 502 })
  }
}

// POST /api/v1/connections/{id}/sdn/vnets
// Stages a provider VNet in a zone ProxCenter does not manage.
async function postHandler(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response

    const body = await readJsonObject(req)
    const vnet = parseVnetId(body.vnet)
    const taken = (await managedVnets(id)).get(vnet)
    if (taken) throw new SdnManagedError(managedMessage("VNet", vnet, taken))
    const zone = typeof body.zone === "string" ? body.zone.trim() : ""
    await assertZoneOpen(id, zone)
    const params = buildVnetParams(body, "create", await zoneTypeOf(gate.conn, zone))

    await pveFetch(gate.conn, "/cluster/sdn/vnets", { method: "POST", body: params })
    return NextResponse.json({ data: { vnet } }, { status: 201 })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}

export const POST = withAudit({ category: "sdn", resourceType: "sdn_vnet", resourceBodyField: "vnet" }, postHandler)
