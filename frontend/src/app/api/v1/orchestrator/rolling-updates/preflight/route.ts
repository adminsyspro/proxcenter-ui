import { NextResponse } from "next/server"

import { getSessionPrisma } from "@/lib/tenant"
import { orchestratorHeaders } from "@/lib/orchestrator/headers"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"
import { loadRelaySshAccess, readRollingRelayRequest } from "@/lib/rolling/relayRequest"

export const runtime = "nodejs"


export async function POST(req: Request) {
  try {
    const read = await readRollingRelayRequest(req)
    if ("response" in read) return read.response
    const { body, connectionId } = read
    const prisma = await getSessionPrisma()

    // SSH credentials (null when SSH is off) and per-node overrides, secrets
    // decrypted here (lib/orchestrator/sshCredentials).
    const loaded = await loadRelaySshAccess(prisma, connectionId)
    if ("response" in loaded) return loaded.response
    const { access } = loaded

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
