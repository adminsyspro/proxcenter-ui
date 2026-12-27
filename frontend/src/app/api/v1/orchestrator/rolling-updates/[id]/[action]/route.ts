import { NextResponse } from "next/server"

import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { mayReachRollingUpdate } from "@/lib/rolling/updateScope"
import { orchestratorHeaders } from "@/lib/orchestrator/headers"
import { orchestratorSegment, OrchestratorPathError } from "@/lib/orchestrator/client"
import { withAudit } from "@/lib/audit/withAudit"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"

export const runtime = "nodejs"


// POST /api/v1/orchestrator/rolling-updates/[id]/[action] — tenant-scoped
// Actions: pause, resume, cancel, approve
async function handlePost(
  _req: Request,
  ctx: { params: Promise<{ id: string; action: string }> }
) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_EXECUTE)
    if (denied) return denied

    const { id, action } = await ctx.params

    const validActions = ["pause", "resume", "cancel", "approve"]
    if (!validActions.includes(action)) {
      return NextResponse.json(
        { error: `Invalid action: ${action}. Valid actions: ${validActions.join(", ")}` },
        { status: 400 }
      )
    }

    // On a cluster of the tenant, and one the caller may act on
    const ruRes = await fetch(`${ORCHESTRATOR_URL}/api/v1/rolling-updates/${orchestratorSegment(id)}`, {
      headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
    })
    const ruData = await ruRes.json().catch(() => null)
    // Its cluster unknown, the right to act on it cannot be judged.
    if (!ruRes.ok) {
      return NextResponse.json({ error: ruData?.error || 'Rolling update not found' }, { status: ruRes.status })
    }
    if (!(await mayReachRollingUpdate(ruData?.data || ruData, PERMISSIONS.AUTOMATION_EXECUTE))) {
      return NextResponse.json({ error: 'Rolling update not found' }, { status: 404 })
    }

    const response = await fetch(`${ORCHESTRATOR_URL}/api/v1/rolling-updates/${orchestratorSegment(id)}/${action}`, {
      method: "POST",
      headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
    })

    const data = await response.json()

    if (!response.ok) {
      return NextResponse.json(
        { error: data.error || `Failed to ${action} rolling update` },
        { status: response.status }
      )
    }

    return NextResponse.json({ data })
  } catch (error: any) {
    if (error instanceof OrchestratorPathError) return NextResponse.json({ error: error.message }, { status: 400 })
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error(`Error in rolling update action:`, error)
    }
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    )
  }
}

export const POST = withAudit({ category: "automation", resourceType: "rolling_update", resourceParam: "id", action: "execute" }, handlePost)
