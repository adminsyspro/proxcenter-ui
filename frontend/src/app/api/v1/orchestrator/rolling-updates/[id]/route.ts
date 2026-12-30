import { NextResponse } from "next/server"

import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { mayReachRollingUpdate } from "@/lib/rolling/updateScope"
import { orchestratorHeaders } from "@/lib/orchestrator/headers"
import { orchestratorSegment, OrchestratorPathError } from "@/lib/orchestrator/client"
import { publicRollingUpdates } from "@/lib/rollingUpdate/publicRollingUpdate"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"

export const runtime = "nodejs"


// GET /api/v1/orchestrator/rolling-updates/[id] — tenant-scoped
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_VIEW)
    if (denied) return denied

    const { id } = await ctx.params

    const response = await fetch(`${ORCHESTRATOR_URL}/api/v1/rolling-updates/${orchestratorSegment(id)}`, {
      headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
    })

    const data = await response.json()

    if (!response.ok) {
      return NextResponse.json(
        { error: data.error || "Rolling update not found" },
        { status: response.status }
      )
    }

    // On a cluster of the tenant, and one the caller may see
    const ru = data?.data || data
    if (!(await mayReachRollingUpdate(ru, PERMISSIONS.AUTOMATION_VIEW))) {
      return NextResponse.json({ error: 'Rolling update not found' }, { status: 404 })
    }

    return NextResponse.json({ data: publicRollingUpdates(data) })
  } catch (error: any) {
    if (error instanceof OrchestratorPathError) return NextResponse.json({ error: error.message }, { status: 400 })
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error("Error getting rolling update:", error)
    }
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    )
  }
}
