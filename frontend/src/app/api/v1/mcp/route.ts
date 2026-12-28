import { NextResponse } from "next/server"

import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import type { Principal } from "@/lib/auth/principal"
import { serveMcp } from "@/lib/mcp/server"
import { denyIaasTenant } from "@/lib/tenant/iaasGuard"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// POST /api/v1/mcp - Model Context Protocol endpoint for external AI
// assistants (roadmap#284). API tokens only, read only.
async function handler(req: Request, ctx: { principal?: Principal }) {
  const principal = ctx?.principal
  if (principal?.kind !== "token") {
    return NextResponse.json({ error: "An API token is required" }, { status: 401 })
  }
  // Like the in-app assistant: its tools name hosts, which a vDC tenant never reads.
  const denied = await denyIaasTenant()
  if (denied) return denied
  return serveMcp(req, principal)
}

export const POST = withPublicApiGuard("mcp", handler)
