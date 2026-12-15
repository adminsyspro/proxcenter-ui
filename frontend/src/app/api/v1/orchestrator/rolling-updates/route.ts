import { NextResponse } from "next/server"

import { getCurrentTenantId, getSessionPrisma, getTenantConnectionIds } from "@/lib/tenant"
import { getTenantInfrastructureScope, maskingScope } from "@/lib/tenant/infraScope"
import { decryptSecret } from "@/lib/crypto/secret"
import { buildOrchestratorSshOverrides } from "@/lib/ssh/node-endpoint-core"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { orchestratorHeaders } from "@/lib/orchestrator/headers"
import { withAudit } from "@/lib/audit/withAudit"
import { publicRollingUpdates } from "@/lib/rollingUpdate/publicRollingUpdate"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"
import { asksForFreeCommands, FREE_COMMANDS_REFUSED } from "@/lib/rolling/freeCommands"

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

    // Verify connection belongs to the caller's current view if specified
    if (connectionId && !perimeterConnectionIds.has(connectionId)) {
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
        ru.connection_id ? perimeterConnectionIds.has(ru.connection_id) : infra.kind === "provider"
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
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_EXECUTE)
    if (denied) return denied

    const prisma = await getSessionPrisma()
    const body = await req.json()

    const connectionId = body.connection_id

    if (!connectionId) {
      return NextResponse.json(
        { error: "connection_id is required" },
        { status: 400 }
      )
    }

    if (asksForFreeCommands(body?.config)) {
      return NextResponse.json({ error: FREE_COMMANDS_REFUSED }, { status: 400 })
    }

    // Get SSH credentials from database
    const connection = await prisma.connection.findUnique({
      where: { id: connectionId },
      select: {
        sshEnabled: true,
        sshPort: true,
        sshUser: true,
        sshAuthMethod: true,
        sshKeyEnc: true,
        sshPassEnc: true,
      },
    })

    if (!connection) {
      return NextResponse.json(
        { error: "Connection not found" },
        { status: 404 }
      )
    }

    if (!connection.sshEnabled) {
      return NextResponse.json(
        { error: "SSH is not enabled for this connection. Rolling update requires SSH access." },
        { status: 400 }
      )
    }

    // Per-node SSH address and port overrides from ManagedHost, in the object
    // form { node: { address, port } } (empty address = Proxmox-reported one,
    // omitted port = connection port).
    const managedHosts = await prisma.managedHost.findMany({
      where: { connectionId },
      select: { node: true, sshAddress: true, sshPort: true },
    })

    const sshOverrides = buildOrchestratorSshOverrides(managedHosts)

    // Build SSH credentials object with decrypted secrets
    const sshCredentials: any = {
      sshEnabled: connection.sshEnabled,
      sshPort: connection.sshPort || 22,
      sshUser: connection.sshUser || "root",
      sshAuthMethod: connection.sshAuthMethod,
    }

    if (connection.sshKeyEnc) {
      try {
        sshCredentials.sshKey = decryptSecret(connection.sshKeyEnc)
      } catch (e: any) {
        if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
          console.error("Failed to decrypt SSH key:", e)
        }
        return NextResponse.json(
          { error: "Failed to decrypt SSH credentials" },
          { status: 500 }
        )
      }
    }

    if (connection.sshPassEnc) {
      try {
        const decrypted = decryptSecret(connection.sshPassEnc)
        if (connection.sshAuthMethod === "key") {
          sshCredentials.sshPassphrase = decrypted
        } else {
          sshCredentials.sshPassword = decrypted
        }
      } catch (e: any) {
        if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
          console.error("Failed to decrypt SSH passphrase/password:", e)
        }
      }
    }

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
