import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { keepOwnVnets, keepZonesOf, sdnOwnNodes, sdnOwnVnets } from "@/lib/vdc/sdnReadScope"
import { sdnNodeStatuses, type SdnNodeStatus } from "@/lib/sdn/nodeStatus"

export const runtime = "nodejs"

function hasPending(arr: any[] | undefined): boolean {
  if (!Array.isArray(arr)) return false
  for (const item of arr) {
    if (!item) continue
    if (item.pending) return true
    if (item.pending_changes && Object.keys(item.pending_changes).length > 0) return true
    if (item.state === "new" || item.state === "changed" || item.state === "deleted") return true
  }
  return false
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

    // /cluster/resources carries the SDN state of every node (pmxcfs, no
    // pvedaemon worker): the only place a node that missed the last apply
    // shows up (lib/sdn/nodeStatus).
    const [versionRes, zonesRes, vnetsRes, ipamsRes, resourcesRes] = await Promise.allSettled([
      pveFetch<any>(conn, "/version"),
      pveFetch<any[]>(conn, "/cluster/sdn/zones?pending=1"),
      pveFetch<any[]>(conn, "/cluster/sdn/vnets?pending=1"),
      pveFetch<any[]>(conn, "/cluster/sdn/ipams"),
      pveFetch<any[]>(conn, "/cluster/resources"),
    ])

    const versionRaw = versionRes.status === "fulfilled" ? versionRes.value : {}
    const versionStr: string = versionRaw?.version || versionRaw?.release || "0.0.0"
    const pveMajor = Number.parseInt(String(versionStr).split(".")[0], 10) || 0

    // A vDC tenant is told about its own VNets and their zones only, and
    // gets no IPAM backend list (roadmap#81).
    const own = await sdnOwnVnets(id)
    const vnets = vnetsRes.status === "fulfilled" ? keepOwnVnets(vnetsRes.value ?? [], own) : null
    let zones = zonesRes.status === "fulfilled" ? (zonesRes.value ?? []) : null
    if (own && zones) zones = keepZonesOf(zones, vnets ?? [])

    const configPending = (zones !== null && hasPending(zones)) || (vnets !== null && hasPending(vnets))

    // A tenant is told about its own zones on its own vDCs' nodes only: a vDC
    // zone spans every node of the cluster, the others are not its business.
    const visibleZones = own ? new Set<string>((zones ?? []).map((z: any) => String(z?.zone ?? ""))) : null
    const visibleNodes = own ? await sdnOwnNodes(id) : null
    const nodes = resourcesRes.status === "fulfilled"
      ? sdnNodeStatuses(resourcesRes.value, visibleZones ? (z: string) => visibleZones.has(z) : undefined)
        .filter((n: SdnNodeStatus) => !visibleNodes || visibleNodes.has(n.node))
      : []
    const pending = configPending || nodes.some((n: SdnNodeStatus) => n.status !== "ok")

    const ipamBackends: string[] = !own && ipamsRes.status === "fulfilled" && Array.isArray(ipamsRes.value)
      ? ipamsRes.value.map((x) => String(x?.ipam || "")).filter(Boolean)
      : []

    return NextResponse.json({
      data: {
        version: { release: versionStr, repoid: versionRaw?.repoid },
        pveMajor,
        pending,
        configPending,
        nodes,
        ipamBackends,
      },
    })
  } catch (e: any) {
    console.error("Error fetching SDN status:", e)
    return NextResponse.json({ error: e?.message || String(e) }, { status: 502 })
  }
}
