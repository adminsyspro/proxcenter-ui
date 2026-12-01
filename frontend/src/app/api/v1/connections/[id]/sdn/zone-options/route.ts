import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { sdnErrorResponse, sdnWriteGate } from "@/lib/sdn/writeGuard"

export const runtime = "nodejs"

interface BridgeChoice {
  iface: string
  nodes: string[]
  vlanAware: boolean
}

// GET /api/v1/connections/{id}/sdn/zone-options
// What the zone dialog offers: the cluster nodes with their address (VXLAN
// peers) and the host bridges (VLAN zones). Read when the dialog opens, one
// /nodes/{node}/network per node, which is not a protected call.
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params
    const gate = await sdnWriteGate(id)
    if ("response" in gate) return gate.response

    const [members, nodeRows] = await Promise.all([
      pveFetch<any[]>(gate.conn, "/cluster/status").catch(() => []),
      pveFetch<any[]>(gate.conn, "/nodes"),
    ])
    const ipByNode = new Map<string, string>()
    for (const m of members ?? []) {
      if (m?.type === "node" && typeof m.name === "string" && typeof m.ip === "string") ipByNode.set(m.name, m.ip)
    }
    const nodes = (nodeRows ?? [])
      .map((n) => ({ node: String(n?.node ?? ""), ip: ipByNode.get(String(n?.node ?? "")) ?? null, online: n?.status === "online" }))
      .filter((n) => n.node)
      .sort((a, b) => a.node.localeCompare(b.node))

    const bridges = new Map<string, BridgeChoice>()
    for (const n of nodes.filter((x) => x.online)) {
      const ifaces = await pveFetch<any[]>(gate.conn, `/nodes/${encodeURIComponent(n.node)}/network?type=any_bridge`).catch(() => [])
      for (const ifc of ifaces ?? []) {
        if (ifc?.type !== "bridge" && ifc?.type !== "OVSBridge") continue
        const iface = String(ifc.iface ?? "")
        if (!iface) continue
        const b = bridges.get(iface) ?? { iface, nodes: [], vlanAware: false }
        b.nodes.push(n.node)
        b.vlanAware = b.vlanAware || Boolean(Number(ifc.bridge_vlan_aware ?? 0)) || ifc.type === "OVSBridge"
        bridges.set(iface, b)
      }
    }

    return NextResponse.json({
      data: { nodes, bridges: [...bridges.values()].sort((a, b) => a.iface.localeCompare(b.iface)) },
    })
  } catch (e) {
    return sdnErrorResponse(e)
  }
}
