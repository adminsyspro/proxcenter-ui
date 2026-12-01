import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { withAudit } from "@/lib/audit/withAudit"
import { writableVnet } from "@/lib/sdn/vnetGuard"
import { buildSubnetParams, parseVnetId, readDhcpRanges } from "@/lib/sdn/vnets"
import { readJsonObject, sdnErrorResponse, sdnWriteGate } from "@/lib/sdn/writeGuard"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ id: string; vnet: string }> }

/** A subnet as the tab shows it: staged values applied, DHCP ranges as {start, end}. */
function subnetView(s: any) {
  const pending = s?.pending && typeof s.pending === "object" && !Array.isArray(s.pending) ? s.pending : {}
  const view = { ...s, ...pending }
  return {
    subnet: view.subnet ?? view.id,
    cidr: view.cidr,
    gateway: view.gateway ?? null,
    snat: Boolean(Number(view.snat ?? 0)),
    dhcpRanges: readDhcpRanges(view["dhcp-range"]),
    dnszoneprefix: view.dnszoneprefix ?? null,
    state: s?.state ?? null,
  }
}

// GET /api/v1/connections/{id}/sdn/vnets/{vnet}/subnets
// The subnets of a provider VNet, staged values included.
export async function GET(_req: Request, ctx: Ctx) {
  try {
    const { id, vnet: raw } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response
    const vnet = parseVnetId(decodeURIComponent(raw))

    const subnets = (await pveFetch<any[]>(gate.conn, `/cluster/sdn/vnets/${encodeURIComponent(vnet)}/subnets?pending=1`)) ?? []
    return NextResponse.json({ data: { subnets: subnets.map(subnetView) } })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}

// POST /api/v1/connections/{id}/sdn/vnets/{vnet}/subnets
// Stages a subnet: CIDR, gateway, SNAT, DHCP ranges, DNS zone prefix.
async function postHandler(req: Request, ctx: Ctx) {
  try {
    const { id, vnet: raw } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response
    const vnet = parseVnetId(decodeURIComponent(raw))
    await writableVnet(id, gate.conn, vnet, "subnets")

    const params = buildSubnetParams(await readJsonObject(req), "create")
    await pveFetch(gate.conn, `/cluster/sdn/vnets/${encodeURIComponent(vnet)}/subnets`, { method: "POST", body: params })
    return NextResponse.json({ data: { vnet, cidr: params.get("subnet") } }, { status: 201 })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}

export const POST = withAudit({ category: "sdn", resourceType: "sdn_subnet", resourceParam: "vnet" }, postHandler)
