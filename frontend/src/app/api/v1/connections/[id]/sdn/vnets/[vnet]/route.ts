import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { withAudit } from "@/lib/audit/withAudit"
import { writableVnet } from "@/lib/sdn/vnetGuard"
import { buildVnetParams, parseVnetId } from "@/lib/sdn/vnets"
import { readJsonObject, sdnErrorResponse, sdnWriteGate } from "@/lib/sdn/writeGuard"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ id: string; vnet: string }> }

// PUT /api/v1/connections/{id}/sdn/vnets/{vnet}
// Stages a new alias, tag or VLAN awareness for a provider VNet.
async function putHandler(req: Request, ctx: Ctx) {
  try {
    const { id, vnet: raw } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response
    const vnet = parseVnetId(decodeURIComponent(raw))
    const { zoneType } = await writableVnet(id, gate.conn, vnet, "update")

    const params = buildVnetParams(await readJsonObject(req), "update", zoneType)
    await pveFetch(gate.conn, `/cluster/sdn/vnets/${encodeURIComponent(vnet)}`, { method: "PUT", body: params })
    return NextResponse.json({ data: { vnet } })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}

// DELETE /api/v1/connections/{id}/sdn/vnets/{vnet}
// Stages the removal; Proxmox refuses it while the VNet has subnets or guests.
async function deleteHandler(_req: Request, ctx: Ctx) {
  try {
    const { id, vnet: raw } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response
    const vnet = parseVnetId(decodeURIComponent(raw))
    await writableVnet(id, gate.conn, vnet, "delete")

    await pveFetch(gate.conn, `/cluster/sdn/vnets/${encodeURIComponent(vnet)}`, { method: "DELETE" })
    return NextResponse.json({ data: { vnet } })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}

export const PUT = withAudit({ category: "sdn", resourceType: "sdn_vnet", resourceParam: "vnet" }, putHandler)
export const DELETE = withAudit({ category: "sdn", resourceType: "sdn_vnet", resourceParam: "vnet" }, deleteHandler)
