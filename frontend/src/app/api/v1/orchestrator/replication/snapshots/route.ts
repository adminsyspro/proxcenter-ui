import { NextRequest, NextResponse } from "next/server"

import type { SnapshotIdentity } from '@/lib/orchestrator/site-recovery.types'
import { SNAPSHOT_DELETE } from "@/lib/orchestrator/bodyShapes"
import { getOrchestratorClient } from "@/lib/orchestrator/client"
import { readKnownFields } from "@/lib/orchestrator/requestBody"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { getTenantConnectionIds } from "@/lib/tenant"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

export async function GET(request: NextRequest) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_VIEW, "global", "*")
    if (denied) return denied

    // Forward the filters the orchestrator already applies before doing any SSH
    // work. They were unreachable from the UI because this handler took no
    // request, so every screen paid for a full cluster-wide inventory.
    const params = request.nextUrl.searchParams
    const clusterId = params.get("cluster_id") || undefined
    const vmidRaw = params.get("vmid")
    const vmid = vmidRaw && /^\d+$/.test(vmidRaw) ? Number.parseInt(vmidRaw, 10) : undefined

    const tenantConnectionIds = await getTenantConnectionIds()
    const client = getOrchestratorClient()
    const response = await client.listMirrorSnapshots({ clusterId, vmid })

    const all = Array.isArray(response.data) ? response.data : []
    const filtered = all.filter((s: any) => !s.cluster_id || tenantConnectionIds.has(s.cluster_id))

    return NextResponse.json(filtered)
  } catch (e: any) {
    // Never answer an empty array here. The inventory has no pagination, so a
    // large estate times out routinely, and returning [] told the operator they
    // had no snapshots at all when they had tens of thousands.
    if (e?.code !== "ORCHESTRATOR_UNAVAILABLE") {
      console.error("Error listing mirror snapshots:", e)
    }

    return NextResponse.json(
      { error: e?.message || "Failed to list snapshots" },
      { status: 502 }
    )
  }
}

async function handlePost(request: NextRequest) {
  try {
    const denied = await checkPermission(PERMISSIONS.AUTOMATION_MANAGE, "global", "*")
    if (denied) return denied

    const read = readKnownFields(await request.json(), SNAPSHOT_DELETE)
    if ('response' in read) return read.response
    const { body } = read
    const items: SnapshotIdentity[] = Array.isArray(body?.items) ? body.items : []
    if (items.length === 0) {
      return NextResponse.json({ error: 'items is required' }, { status: 400 })
    }

    if (items.some(item => item.storage_engine === 'zfs' && !item.node)) {
      return NextResponse.json({ error: 'ZFS snapshot node is required' }, { status: 400 })
    }

    // Tenant-scope filter: drop items whose cluster is not owned by the current tenant
    const tenantConnectionIds = await getTenantConnectionIds()
    const scoped = items.filter((it: any) => it.cluster_id && tenantConnectionIds.has(it.cluster_id))
    if (scoped.length === 0) {
      return NextResponse.json({ deleted: [], failed: [] })
    }

    const client = getOrchestratorClient()
    const response = await client.deleteMirrorSnapshots(scoped)
    return NextResponse.json(response.data)
  } catch (e: any) {
    if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error("Error deleting mirror snapshots:", e)
    }
    return NextResponse.json(
      { error: e?.message || "Failed to delete snapshots" },
      { status: 500 }
    )
  }
}

export const POST = withAudit({ category: "replication", resourceType: "snapshot", action: "snapshot" }, handlePost)
