import { NextResponse } from 'next/server'

import { licenseExcludedResponse } from '@/lib/api/response'
import { cephNodeOrderOf, onCephNode } from '@/lib/ceph/cephNode'
import { clusterNetworks } from '@/lib/ceph/serverNetworks'
import { denyIaasTenantCeph } from '@/lib/ceph/tenantGuard'
import { getConnectionById, isConnectionNotFoundError } from '@/lib/connections/getConnection'
import { mapWithConcurrency } from '@/lib/inventory/concurrency'
import { pveFetch } from '@/lib/proxmox/client'
import { buildNodeResourceId, checkPermission, PERMISSIONS } from '@/lib/rbac'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/*
   Networks of the servers of a Ceph cluster, for the server view of the overview. Read when that view
   opens, never polled: the state of the cluster, the two networks of Ceph, the members of Corosync, then
   one read per online node. Read only, no SSH.
*/

/** Nodes read at the same time: half of what pveproxy takes well, the page has other reads going. */
const CONCURRENCY = 8
const KEYS = 'global:public_network;global:cluster_network'

type StatusRow = { type?: string; name?: string; online?: number | boolean }

/** The addresses of a node need the right to see its network, as on its own page. */
async function readableNodes(id: string, rows: StatusRow[]): Promise<Set<string>> {
  const readable = new Set<string>()

  for (const { name } of rows) {
    if (name && (await checkPermission(PERMISSIONS.NODE_NETWORK, 'node', buildNodeResourceId(id, name))) === null) readable.add(name)
  }

  return readable
}

/** GET /api/v1/connections/[id]/ceph/networks → { data: CephNetworks } */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params
    const denied = await checkPermission(PERMISSIONS.CONNECTION_VIEW, 'connection', id)
    if (denied) return denied
    const cephDenied = await denyIaasTenantCeph()
    if (cephDenied) return cephDenied

    const conn = await getConnectionById(id)
    const status = await pveFetch<StatusRow[]>(conn, '/cluster/status')
    const rows = (Array.isArray(status) ? status : []).filter(r => r.type === 'node' && r.name)
    const order = await cephNodeOrderOf(conn, status)
    if (order.length === 0) return NextResponse.json({ error: 'No online node found' }, { status: 404 })

    const readable = await readableNodes(id, rows)

    const [cfg, members, ifaces] = await Promise.all([
      onCephNode(order, n => pveFetch<unknown>(conn, `/nodes/${encodeURIComponent(n)}/ceph/cfg/value?config-keys=${encodeURIComponent(KEYS)}`)).then(r => r.value, () => null),
      pveFetch<{ name?: string; node?: string }[]>(conn, '/cluster/config/nodes').catch(() => null),
      mapWithConcurrency(rows, CONCURRENCY, async ({ name = '', online }): Promise<[string, unknown]> => {
        const read = Boolean(online) && readable.has(name)

        return [name, read ? await pveFetch<unknown>(conn, `/nodes/${encodeURIComponent(name)}/network`).catch(() => null) : null]
      }),
    ])
    const shown = Array.isArray(members) ? members.filter(m => readable.has(String(m?.name ?? m?.node))) : null

    return NextResponse.json({ data: clusterNetworks(cfg, shown, Object.fromEntries(ifaces)) })
  } catch (e) {
    const excluded = licenseExcludedResponse(e)
    if (excluded) return excluded
    if (isConnectionNotFoundError(e)) return NextResponse.json({ error: 'Connection not found' }, { status: 404 })
    console.error('[ceph/networks] GET Error:', String(e instanceof Error ? e.message : e).replace(/[\r\n]/g, ''))

    return NextResponse.json({ error: 'Failed to read the networks of the cluster' }, { status: 500 })
  }
}
