import { NextRequest, NextResponse } from "next/server"

import { PLAN_TEST_FAILOVER } from "@/lib/orchestrator/bodyShapes"
import { getOrchestratorClient } from "@/lib/orchestrator/client"
import { readKnownFields } from "@/lib/orchestrator/requestBody"
import { checkPlanTenantScope } from "@/lib/orchestrator/planTenantScope"
import { replicationErrorResponse } from "@/lib/orchestrator/replicationError"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

async function handlePost(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_MANAGE, "global", "*")

    if (denied) return denied

    const { id } = await params
    const { denied: scopeDenied } = await checkPlanTenantScope(id)

    if (scopeDenied) return scopeDenied

    // The body is optional.
    const raw = await request.json().catch(() => undefined)
    const read = raw ? readKnownFields(raw, PLAN_TEST_FAILOVER) : { body: undefined }
    if ('response' in read) return read.response
    const { body } = read
    const response = await getOrchestratorClient().testFailover(id, body)

    return NextResponse.json(response.data)
  } catch (e: any) {
    if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error("Error executing test failover:", e)
    }

    // Keep the orchestrator's own status: its 409 (a test already active on
    // the plan) used to be flattened to a 500 the dialog could not tell apart.
    return replicationErrorResponse(e, "Failed to execute test failover")
  }
}

export const POST = withAudit({ category: "replication", resourceType: "plan", resourceParam: "id", action: "failover" }, handlePost)
