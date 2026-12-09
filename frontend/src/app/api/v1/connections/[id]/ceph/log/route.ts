import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { denyIaasTenantCeph } from "@/lib/ceph/tenantGuard"
import { CEPH_LOG_LINES, cephLogStart, parseCephLogLine } from "@/lib/ceph/cephLog"
import { assertNodeName } from "@/lib/ssh/validate"

export const runtime = "nodejs"

/*
   The last lines of the Ceph cluster log of a node, for the Logs tab of the
   cockpit (ui#1450). PVE serves /var/log/ceph/ceph.log by line ranges: one
   read of one line for the total, one of the last 500. About 0.1 s each on
   the lab; the tab reads every 10 s while it is open. Without a node, the
   route lists the online nodes once and reads the first; the refreshes name
   their node and skip that list: two PVE reads each.
*/

function nodeName(raw: string): string | null {
  try {
    return assertNodeName(raw)
  } catch {
    return null
  }
}

interface PveLogPage { total?: number; data?: { n: number; t: string }[] }

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> | { id: string } }) {
  try {
    const { id } = await Promise.resolve(ctx.params)
    if (!id) return NextResponse.json({ error: "Missing params.id" }, { status: 400 })

    const denied = await checkPermission(PERMISSIONS.CONNECTION_VIEW, "connection", id)
    if (denied) return denied
    // Ceph is a whole-cluster object: an IaaS tenant gets 404, before any PVE call.
    const cephDenied = await denyIaasTenantCeph()
    if (cephDenied) return cephDenied

    const asked = new URL(req.url).searchParams.get("node")
    // The name goes into the PVE path: a node name, or nothing.
    const askedNode = asked === null ? null : nodeName(asked)
    if (asked !== null && !askedNode) return NextResponse.json({ error: "Invalid node name" }, { status: 400 })

    const conn = await getConnectionById(id)
    let nodes: string[] | undefined
    let node = askedNode
    if (!node) {
      nodes = (await pveFetch<{ node: string; status?: string }[]>(conn, "/nodes"))
        .filter(n => n.status === "online")
        .map(n => n.node)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      node = nodes[0] ?? null
    }
    if (!node) return NextResponse.json({ error: "No online node" }, { status: 503 })

    const base = `/nodes/${encodeURIComponent(node)}/ceph/log`
    const head = await pveFetch<PveLogPage>(conn, `${base}?start=0&limit=1`, {}, { envelope: true })
    const total = Number(head?.total ?? 0)
    const page = await pveFetch<PveLogPage>(conn, `${base}?start=${cephLogStart(total)}&limit=${CEPH_LOG_LINES}`, {}, { envelope: true })
    const entries = (page?.data ?? []).map(l => parseCephLogLine(l.n, l.t))

    return NextResponse.json({ data: { node, ...(nodes ? { nodes } : {}), total, entries } })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}
