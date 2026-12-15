import { NextResponse } from "next/server"

import { getSessionPrisma } from "@/lib/tenant"
import { decryptSecret } from "@/lib/crypto/secret"
import { buildOrchestratorSshOverrides } from "@/lib/ssh/node-endpoint-core"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { orchestratorHeaders } from "@/lib/orchestrator/headers"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"
import { asksForFreeCommands, FREE_COMMANDS_REFUSED } from "@/lib/rolling/freeCommands"

export const runtime = "nodejs"


export async function POST(req: Request) {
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

    // Per-node SSH address and port overrides from ManagedHost, in the object
    // form { node: { address, port } } (empty address = Proxmox-reported one,
    // omitted port = connection port).
    const managedHosts = await prisma.managedHost.findMany({
      where: { connectionId },
      select: { node: true, sshAddress: true, sshPort: true },
    })

    const sshOverrides = buildOrchestratorSshOverrides(managedHosts)

    // Build SSH credentials if enabled
    let sshCredentials: any = null
    
    if (connection.sshEnabled) {
      sshCredentials = {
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

    const response = await fetch(`${ORCHESTRATOR_URL}/api/v1/rolling-updates/preflight`, {
      method: "POST",
      headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    })

    const data = await response.json()

    if (!response.ok) {
      return NextResponse.json(
        { error: data.error || "Preflight check failed" },
        { status: response.status }
      )
    }

    return NextResponse.json({ data })
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error("Error in rolling update preflight:", error)
    }
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    )
  }
}
