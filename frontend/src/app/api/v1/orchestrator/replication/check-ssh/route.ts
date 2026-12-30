import { NextRequest, NextResponse } from "next/server"

import { REPLICATION_CHECK } from "@/lib/orchestrator/bodyShapes"
import { getOrchestratorClient } from "@/lib/orchestrator/client"
import { readKnownFields } from "@/lib/orchestrator/requestBody"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { getTenantConnectionIds } from "@/lib/tenant"

export const runtime = "nodejs"

export async function POST(request: NextRequest) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_MANAGE, "global", "*")

    if (denied) return denied

    const read = readKnownFields(await request.json(), REPLICATION_CHECK)
    if ('response' in read) return read.response
    const { body } = read

    // Verify both connection IDs belong to the tenant
    const tenantConnectionIds = await getTenantConnectionIds()

    if (body.source_cluster && !tenantConnectionIds.has(body.source_cluster)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 })
    }

    if (body.target_cluster && !tenantConnectionIds.has(body.target_cluster)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 })
    }

    const client = getOrchestratorClient()
    const response = await client.checkSSHConnectivity(body)

    return NextResponse.json(response.data)
  } catch (e: any) {
    return NextResponse.json(
      { connected: false, source_node: "", target_node: "", target_ip: "", error: e?.message || "Failed to check SSH connectivity" },
      { status: 200 }
    )
  }
}
