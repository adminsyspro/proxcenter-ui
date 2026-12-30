import { NextRequest, NextResponse } from "next/server"

import { REPLICATION_JOB_UPDATE } from "@/lib/orchestrator/bodyShapes"
import { getOrchestratorClient, parseOrchestratorError } from "@/lib/orchestrator/client"
import { readKnownFields } from "@/lib/orchestrator/requestBody"
import { replicationErrorResponse } from "@/lib/orchestrator/replicationError"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { withAudit } from "@/lib/audit/withAudit"
import { getReplicationScope, itemForAction } from "@/lib/orchestrator/replicationScope"

export const runtime = "nodejs"

/**
 * The job when the current tenant may act on it. A job whose connection was
 * deleted is reachable by the provider for reading and deletion only (ui#1394).
 */
async function verifyJobOwnership(id: string, allowOrphan = false) {
  const client = getOrchestratorClient()
  const [scope, response] = await Promise.all([getReplicationScope(), client.getReplicationJob(id)])

  return itemForAction(response.data, scope, { allowOrphan })
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_VIEW, "global", "*")

    if (denied) return denied

    const { id } = await params
    const job = await verifyJobOwnership(id, true)

    if (!job) {
      return NextResponse.json({ error: "Not found" }, { status: 404 })
    }

    return NextResponse.json(job)
  } catch (e: any) {
    if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error("Error fetching replication job:", e)
    }

    return NextResponse.json(
      { error: e?.message || "Failed to fetch replication job" },
      { status: 500 }
    )
  }
}

async function handlePut(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_MANAGE, "global", "*")

    if (denied) return denied

    const { id } = await params
    const job = await verifyJobOwnership(id)

    if (!job) {
      return NextResponse.json({ error: "Not found" }, { status: 404 })
    }

    const read = readKnownFields(await request.json(), REPLICATION_JOB_UPDATE)
    if ('response' in read) return read.response
    const { body } = read
    const client = getOrchestratorClient()
    const response = await client.updateReplicationJob(id, body)

    return NextResponse.json(response.data)
  } catch (e: any) {
    if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error("Error updating replication job:", e)
    }

    // The orchestrator refuses some edits for good reasons (a guest whose
    // replica runs, one a recovery plan lists, one another job replicates):
    // pass its own message and status through, instead of wrapping them in a
    // 500 that reads "Orchestrator 400: {json}" in the dialog.
    const upstream = parseOrchestratorError(e)

    if (upstream) {
      return NextResponse.json({ error: upstream.message }, { status: upstream.status })
    }

    return NextResponse.json(
      { error: e?.message || "Failed to update replication job" },
      { status: 500 }
    )
  }
}

async function handleDelete(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_MANAGE, "global", "*")

    if (denied) return denied

    const { id } = await params
    const job = await verifyJobOwnership(id, true)

    if (!job) {
      return NextResponse.json({ error: "Not found" }, { status: 404 })
    }

    const client = getOrchestratorClient()
    const response = await client.deleteReplicationJob(id)

    return NextResponse.json(response.data)
  } catch (e: any) {
    // 409 while a test failover holds the job's replicas: keep the orchestrator's status
    return replicationErrorResponse(e, "Failed to delete replication job")
  }
}

export const PUT = withAudit({ category: "replication", resourceType: "job", resourceParam: "id" }, handlePut)
export const DELETE = withAudit({ category: "replication", resourceType: "job", resourceParam: "id" }, handleDelete)
