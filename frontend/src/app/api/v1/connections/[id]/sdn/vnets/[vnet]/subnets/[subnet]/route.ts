import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { withAudit } from "@/lib/audit/withAudit"
import { writableVnet } from "@/lib/sdn/vnetGuard"
import { buildSubnetParams, parseSubnetId, parseVnetId } from "@/lib/sdn/vnets"
import { readJsonObject, sdnErrorResponse, sdnWriteGate } from "@/lib/sdn/writeGuard"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ id: string; vnet: string; subnet: string }> }

function subnetPath(vnet: string, subnet: string): string {
  return `/cluster/sdn/vnets/${encodeURIComponent(vnet)}/subnets/${encodeURIComponent(subnet)}`
}

// PUT /api/v1/connections/{id}/sdn/vnets/{vnet}/subnets/{subnet}
// Stages new options for a subnet; its CIDR cannot change.
async function putHandler(req: Request, ctx: Ctx) {
  try {
    const { id, vnet: rawVnet, subnet: rawSubnet } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response
    const vnet = parseVnetId(decodeURIComponent(rawVnet))
    const subnet = parseSubnetId(decodeURIComponent(rawSubnet))
    await writableVnet(id, gate.conn, vnet, "subnets")

    const current = await pveFetch<any>(gate.conn, `${subnetPath(vnet, subnet)}?pending=1`)
    const params = buildSubnetParams(await readJsonObject(req), "update", current?.cidr ?? current?.pending?.cidr)
    await pveFetch(gate.conn, subnetPath(vnet, subnet), { method: "PUT", body: params })
    return NextResponse.json({ data: { vnet, subnet } })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}

// DELETE /api/v1/connections/{id}/sdn/vnets/{vnet}/subnets/{subnet}
async function deleteHandler(_req: Request, ctx: Ctx) {
  try {
    const { id, vnet: rawVnet, subnet: rawSubnet } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response
    const vnet = parseVnetId(decodeURIComponent(rawVnet))
    const subnet = parseSubnetId(decodeURIComponent(rawSubnet))
    await writableVnet(id, gate.conn, vnet, "subnets")

    await pveFetch(gate.conn, subnetPath(vnet, subnet), { method: "DELETE" })
    return NextResponse.json({ data: { vnet, subnet } })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}

export const PUT = withAudit({ category: "sdn", resourceType: "sdn_subnet", resourceParam: "subnet" }, putHandler)
export const DELETE = withAudit({ category: "sdn", resourceType: "sdn_subnet", resourceParam: "subnet" }, deleteHandler)
