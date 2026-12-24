import { NextResponse } from "next/server"

import { getFleetPrisma } from "@/lib/connections/ownerPrisma"
import { checkPermission, getCurrentRbacInfraScope, isConnectionVisible, PERMISSIONS } from "@/lib/rbac"
import { isNodeInScope } from "@/lib/rbac/nodeList"

export const runtime = "nodejs"

/**
 * GET /api/v1/tags — list all distinct ProxCenter tags from connections and hosts
 */
export async function GET() {
  try {
    const denied = await checkPermission(PERMISSIONS.CONNECTION_VIEW)
    if (denied) return denied

    const prisma = await getFleetPrisma()

    const [connRows, hostRows] = await Promise.all([
      prisma.connection.findMany({
        where: { tags: { not: null } },
        select: { id: true, tags: true },
      }),
      prisma.managedHost.findMany({
        where: { tags: { not: null } },
        select: { connectionId: true, node: true, tags: true },
      }),
    ])
    // connection.view passes on a grant scoped to any connection: only the
    // tags of the clusters and nodes the caller's grants name.
    const scope = await getCurrentRbacInfraScope(PERMISSIONS.CONNECTION_VIEW)
    const visibleConns = connRows.filter(c => !scope || isConnectionVisible(scope, c.id))
    const visibleHosts = hostRows.filter(h => (h.connectionId ? isNodeInScope(scope, h.connectionId, h.node) : !scope))

    const tagSet = new Set<string>()

    for (const row of [...visibleConns, ...visibleHosts]) {
      if (row.tags) {
        for (const t of String(row.tags).split(';')) {
          const trimmed = t.trim()
          if (trimmed) tagSet.add(trimmed)
        }
      }
    }

    return NextResponse.json({ data: Array.from(tagSet).sort((a, b) => a.localeCompare(b)) })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}
