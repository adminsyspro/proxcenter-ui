import { NextResponse } from "next/server"

import { getCurrentTenantId, getTenantConnectionIds } from "@/lib/tenant"
import { getTenantInfrastructureScope, maskingScope } from "@/lib/tenant/infraScope"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { connectionReach } from "@/lib/rbac/connectionReach"
import { orchestratorHeaders } from "@/lib/orchestrator/headers"
import { withAudit } from "@/lib/audit/withAudit"
import { publicRollingUpdates } from "@/lib/rollingUpdate/publicRollingUpdate"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"
import { loadRelaySshAccess, readRollingRelayRequest } from "@/lib/rolling/relayRequest"

export const runtime = "nodejs"


// GET /api/v1/orchestrator/rolling-updates — tenant-filtered
export async function GET(req: Request) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_VIEW)
    if (denied) return denied

    const { searchParams } = new URL(req.url)
    const connectionId = searchParams.get("connection_id")

    // iaas: the LIST perimeter follows the vDC view context (narrowed
    // connection set — missing key = deny). The union set only backs
    // provider/msp and ownership verdicts elsewhere.
    const tenantConnectionIds = await getTenantConnectionIds()
    const infra = await getTenantInfrastructureScope(await getCurrentTenantId())
    const vdcScope = maskingScope(infra)
    const perimeterConnectionIds = vdcScope ? vdcScope.connectionIds : tenantConnectionIds
    // An update lists every node and guest of its cluster: the right to see it is on the cluster.
    const reach = await connectionReach(PERMISSIONS.AUTOMATION_VIEW)
    const visible = (id: string) => perimeterConnectionIds.has(id) && reach.has(id)

    // Verify connection belongs to the caller's current view if specified
    if (connectionId && !visible(connectionId)) {
      return NextResponse.json({ error: 'Connection not found' }, { status: 404 })
    }

    let url = `${ORCHESTRATOR_URL}/api/v1/rolling-updates`
    if (connectionId) {
      url += `?connection_id=${encodeURIComponent(connectionId)}`
    }

    const response = await fetch(url, {
      headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
    })

    const data = await response.json()

    if (!response.ok) {
      return NextResponse.json(
        { error: data.error || "Failed to get rolling updates" },
        { status: response.status }
      )
    }

    // Filter results by the caller's current view. Deny-by-default: a row
    // with no connection_id is provider-only (never "no key = pass"), same
    // rule as the jobs and changes feeds.
    const items = Array.isArray(data) ? data : (data?.data || data)
    if (Array.isArray(items)) {
      const filtered = items.filter((ru: any) =>
        ru.connection_id ? visible(ru.connection_id) : infra.kind === "provider" && reach.all
      )
      return NextResponse.json({ data: publicRollingUpdates(filtered) })
    }

    return NextResponse.json({ data: publicRollingUpdates(data) })
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error("Error getting rolling updates:", error)
    }
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    )
  }
}

// POST /api/v1/orchestrator/rolling-updates - Start a new rolling update
async function handlePost(req: Request) {
  try {
    const read = await readRollingRelayRequest(req)
    if ("response" in read) return read.response
    const { body, connectionId } = read

    // SSH credentials and per-node overrides, secrets decrypted here
    // (lib/orchestrator/sshCredentials).
    const loaded = await loadRelaySshAccess(connectionId)
    if ("response" in loaded) return loaded.response
    const { access } = loaded

    if (!access.sshEnabled) {
      return NextResponse.json(
        { error: "SSH is not enabled for this connection. Rolling update requires SSH access." },
        { status: 400 }
      )
    }

    const sshCredentials = access.credentials
    const sshOverrides = access.overrides

    // Add SSH credentials and overrides to the config
    const payload = {
      ...body,
      config: {
        ...body.config,
        ssh_credentials: sshCredentials,
        ...(Object.keys(sshOverrides).length > 0 && { ssh_overrides: sshOverrides }),
      },
    }

    const response = await fetch(`${ORCHESTRATOR_URL}/api/v1/rolling-updates`, {
      method: "POST",
      headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    })

    const data = await response.json()

    if (!response.ok) {
      return NextResponse.json(
        { error: data.error || "Failed to start rolling update" },
        { status: response.status }
      )
    }

    return NextResponse.json({ data: publicRollingUpdates(data) })
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error("Error starting rolling update:", error)
    }
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    )
  }
}

export const POST = withAudit({ category: "automation", resourceType: "rolling_update" }, handlePost)
