import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { denyIaasTenantCeph } from "@/lib/ceph/tenantGuard"
import { CEPH_LOG_LINES, cephLogStart, parseCephLogLine } from "@/lib/ceph/cephLog"
import { onCephNode, onlineNodes, readCephNodeOrder } from "@/lib/ceph/cephNode"
import { resolvePveNode } from "@/lib/ceph/osdTable"
import { assertNodeName } from "@/lib/ssh/validate"

export const runtime = "nodejs"

/*
   The last lines of the Ceph cluster log of a node, for the Logs tab of the
   cockpit (ui#1450). PVE serves /var/log/ceph/ceph.log by line ranges: one
   read of one line for the total, one of the last 500. About 0.1 s each on
   the lab; the tab reads every 10 s while it is open. The refreshes name
   their node: two PVE reads each.

   Without a node (the first read of the tab), the route picks one that can
   serve the log (ui#1617). The cluster log is written by the monitors, and
   PVE refuses any Ceph read on a node without ceph-mon: the online nodes that
   carry a monitor are the ones to offer, the first of them is read. Two
   cluster-level reads in parallel (/nodes and the few hundred bytes of
   /cluster/ceph/metadata?scope=versions) give a node that has ceph-mon, its
   monitor list gives the monitors' nodes. The first read makes five PVE
   reads where it made three, once per opening of the tab.
*/

function nodeName(raw: string): string | null {
  try {
    return assertNodeName(raw)
  } catch {
    return null
  }
}

interface PveLogPage { total?: number; data?: { n: number; t: string }[] }

const logPath = (node: string) => `/nodes/${encodeURIComponent(node)}/ceph/log`

/**
 * The nodes that can serve the cluster log, sorted: the online nodes that
 * carry a monitor. When the monitor list names none of them (unreadable, or
 * monitors under names PVE does not know), the online nodes with ceph-mon.
 */
async function logNodes(conn: Awaited<ReturnType<typeof getConnectionById>>): Promise<string[]> {
  const { nodes, order } = await readCephNodeOrder(conn)
  if (order.length === 0) return []

  const online = onlineNodes(nodes)
  const pveNodes = nodes.map(n => n?.node).filter((n): n is string => typeof n === "string")
  const mons = await onCephNode(order, n => pveFetch<{ name?: unknown; host?: unknown }[]>(conn, `/nodes/${encodeURIComponent(n)}/ceph/mon`))
    .then(r => (Array.isArray(r.value) ? r.value : []))
    .catch(() => [])
  const monNodes = new Set<string>()
  for (const m of mons) {
    const host = typeof m?.host === "string" ? resolvePveNode(m.host, pveNodes) : null
    const node = host ?? (typeof m?.name === "string" ? resolvePveNode(m.name, pveNodes) : null)
    if (node && online.includes(node)) monNodes.add(node)
  }

  return monNodes.size > 0 ? online.filter(n => monNodes.has(n)) : order
}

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
    const readHead = (n: string) => pveFetch<PveLogPage>(conn, `${logPath(n)}?start=0&limit=1`, {}, { envelope: true })

    let node = askedNode
    let nodes: string[] | undefined
    let head: PveLogPage | undefined
    if (node) {
      head = await readHead(node)
    } else {
      nodes = await logNodes(conn)
      if (nodes.length === 0) return NextResponse.json({ error: "No online node" }, { status: 503 })
      const read = await onCephNode(nodes, readHead)
      node = read.node
      head = read.value
      // A node PVE refused cannot be offered either.
      nodes = nodes.filter(n => !read.skipped.includes(n))
    }

    const total = Number(head?.total ?? 0)
    const page = await pveFetch<PveLogPage>(conn, `${logPath(node)}?start=${cephLogStart(total)}&limit=${CEPH_LOG_LINES}`, {}, { envelope: true })
    const entries = (page?.data ?? []).map(l => parseCephLogLine(l.n, l.t))

    return NextResponse.json({ data: { node, ...(nodes ? { nodes } : {}), total, entries } })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}
