import { NextResponse } from "next/server"

import { getConnectionById } from "@/lib/connections/getConnection"
import { prisma } from "@/lib/db/prisma"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { resolveCallerInfraScope } from "@/lib/tenant/iaasGuard"
import { maskingScope } from "@/lib/tenant/infraScope"
import { pickPlacementNode, placementUnavailableResponse, readPlacementNodes, readStorageNodes } from "@/lib/vdc/placement"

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
    // A node that joined the cluster may not hold the vDC primary storage yet:
    // only a node where it is available can take the guest.
    const vdc = await prisma.vdc.findFirst({
      where: { tenantId: caller.tenantId, connectionId: id, enabled: true },
      select: { primaryStorage: true },
    })
    const [nodes, storageNodes] = await Promise.all([
      readPlacementNodes(conn),
      vdc?.primaryStorage ? readStorageNodes(conn, vdc.primaryStorage) : Promise.resolve(undefined),
    ])
    const node = pickPlacementNode(nodes, scope.nodesByConnection.get(id) ?? new Set<string>(), storageNodes)
    if (node === null) return placementUnavailableResponse()

    return NextResponse.json({ data: { node } })
  } catch (err: any) {
    console.warn(`[vdc/placement] cluster ${id} could not be read: ${err?.message}`)

    return placementUnavailableResponse()
  }
}
