import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { withAudit } from "@/lib/audit/withAudit"
import { SdnManagedError } from "@/lib/sdn/errors"
import { managedMessage, managedZones } from "@/lib/sdn/managed"
import { buildZoneParams, parseZoneId } from "@/lib/sdn/zones"
import { readJsonObject, sdnErrorResponse, sdnWriteGate } from "@/lib/sdn/writeGuard"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ id: string; zone: string }> }

/** The zone id from the URL, refused when ProxCenter manages that zone. */
async function unmanagedZone(connectionId: string, raw: string): Promise<string> {
  const zone = parseZoneId(decodeURIComponent(raw))
  const managed = (await managedZones(connectionId)).get(zone)
  if (managed) throw new SdnManagedError(managedMessage("zone", zone, managed))
  return zone
}

// PUT /api/v1/connections/{id}/sdn/zones/{zone}
// Stages new settings for a Simple, VLAN or VXLAN zone; a field sent empty is cleared.
async function putHandler(req: Request, ctx: Ctx) {
  try {
    const { id, zone: raw } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response
    const zone = await unmanagedZone(id, raw)

    const body = await readJsonObject(req)
    const current = await pveFetch<any>(gate.conn, `/cluster/sdn/zones/${encodeURIComponent(zone)}?pending=1`)
    const params = buildZoneParams(body, "update", current?.type)

    await pveFetch(gate.conn, `/cluster/sdn/zones/${encodeURIComponent(zone)}`, { method: "PUT", body: params })
    return NextResponse.json({ data: { zone } })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}

// DELETE /api/v1/connections/{id}/sdn/zones/{zone}
// Stages the removal; Proxmox refuses it while a VNet still uses the zone.
async function deleteHandler(_req: Request, ctx: Ctx) {
  try {
    const { id, zone: raw } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response
    const zone = await unmanagedZone(id, raw)

    await pveFetch(gate.conn, `/cluster/sdn/zones/${encodeURIComponent(zone)}`, { method: "DELETE" })
    return NextResponse.json({ data: { zone } })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}

export const PUT = withAudit({ category: "sdn", resourceType: "sdn_zone", resourceParam: "zone" }, putHandler)
export const DELETE = withAudit({ category: "sdn", resourceType: "sdn_zone", resourceParam: "zone" }, deleteHandler)
