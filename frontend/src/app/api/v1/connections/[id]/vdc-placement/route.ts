import { NextResponse } from "next/server"

import { getConnectionById } from "@/lib/connections/getConnection"
import { prisma } from "@/lib/db/prisma"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { resolveCallerInfraScope } from "@/lib/tenant/iaasGuard"
import { maskingScope } from "@/lib/tenant/infraScope"
import { narrowNodes, pickPlacementNode, placementUnavailableResponse, readPlacementNodes, readStorageMap, readZonePeerNodes, usablePlacementNodes } from "@/lib/vdc/placement"
import { writableStoragesFor } from "@/lib/vdc/scope"

export const runtime = "nodejs"

/**
 * GET /api/v1/connections/{id}/vdc-placement
 *
 * The host the server picks for a vDC tenant's new guest (lib/vdc/placement).
 * The creation dialogs load their per-node lists (storages, ISOs, bridges)
 * on it and send it back with the creation. The provider and an MSP tenant
 * choose their node themselves: 403.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params

  const denied = await checkPermission(PERMISSIONS.NODE_VIEW)
  if (denied) return denied

  const caller = await resolveCallerInfraScope()
  if (caller.ok === false) return caller.response

  const scope = maskingScope(caller.infra)
  if (!scope) return NextResponse.json({ error: "Placement is chosen by the caller outside a vDC" }, { status: 403 })
  if (!scope.connectionIds.has(id)) return NextResponse.json({ error: "Not found" }, { status: 404 })

  try {
    const conn = await getConnectionById(id)
    // A vDC covers its whole cluster, but what was written in Proxmox for it
    // does not follow a node that joins later: its primary storage may not be
    // configured there, the PBS storage of the tenant is restricted to the
    // nodes it was created for, and the peers of its VXLAN zone date from the
    // zone (lib/vdc/clusterGrowth brings the last two in step, when it can).
    // Only a node holding the primary storage can take the guest; among those
    // able to take one now, a node inside its zone is preferred first (a
    // guest cut from the tenant network is the worst outcome), then one
    // holding its backup storage, then every storage policy of the vDC.
    const vdc = await prisma.vdc.findFirst({
      where: { tenantId: caller.tenantId, connectionId: id, enabled: true },
      select: { primaryStorage: true, sdnZoneName: true },
    })
    const [nodes, storages, peerNodes] = await Promise.all([
      readPlacementNodes(conn),
      readStorageMap(conn),
      readZonePeerNodes(conn, vdc?.sdnZoneName),
    ])
    const allowed = scope.nodesByConnection.get(id) ?? new Set<string>()
    let candidates = usablePlacementNodes(nodes, allowed)
    if (vdc?.primaryStorage) {
      const primary = storages.get(vdc.primaryStorage)?.nodes ?? new Set<string>()
      candidates = new Set([...candidates].filter(n => primary.has(n)))
    }
    const others = [...writableStoragesFor(scope, id)]
      .filter(name => name !== vdc?.primaryStorage)
      .map(name => storages.get(name))
    const policyNodes = others.filter(entry => entry && entry.type !== "pbs").map(entry => entry?.nodes)
    const backupNodes = others.filter(entry => entry?.type === "pbs").map(entry => entry?.nodes)
    const eligible = candidates.size === 0 ? candidates : narrowNodes(candidates, [peerNodes, ...backupNodes, ...policyNodes])
    const node = pickPlacementNode(nodes, allowed, eligible)
    if (node === null) return placementUnavailableResponse()

    return NextResponse.json({ data: { node } })
  } catch (err: any) {
    console.warn(`[vdc/placement] cluster ${id} could not be read: ${err?.message}`)

    return placementUnavailableResponse()
  }
}
