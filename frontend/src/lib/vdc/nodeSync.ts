/**
 * Keeps the node list of every vDC in step with its cluster.
 *
 * A vDC stores the nodes of its cluster (`vdc_nodes`), and that list bounds
 * what the tenant sees and where it may create: the inventory, the alerts,
 * the tasks and the quota checks all read it. It used to be written only when
 * the vDC was created, so a node that joined the cluster afterwards stayed
 * outside every vDC: the pool guests placed on it (by HA, DRS or a provider
 * migration) still counted in the quota, but vanished from the tenant view,
 * and the tenant could not create there.
 *
 * The inventory fan-out already reads `/nodes` of every cluster; it hands the
 * names here, so the sync costs no Proxmox call. Nodes are only ever ADDED:
 * a cluster that answers partially, or not at all, must never take a node
 * (and the guests on it) away from a tenant. An explicit edit of the vDC is
 * the only way a node leaves the list.
 *
 * The database is read once per connection while its node set is unchanged,
 * and again after VDC_NODE_SYNC_RECHECK_MS or as soon as a vDC of the
 * connection is written (forgetVdcNodeSync), so a list rewritten by an edit
 * or a restore is completed again without waiting for the cluster to change.
 */
import { randomUUID } from 'node:crypto'

import { prisma } from '@/lib/db/prisma'

import { clearVdcScopeCache } from './scope'

export const VDC_NODE_SYNC_RECHECK_MS = 5 * 60_000

/** Per connection: the node set last reconciled, and when. */
const lastSync = new Map<string, { key: string; at: number }>()

/** Drop the memo of one connection, or of all of them, after a vDC write. */
export function forgetVdcNodeSync(connectionId?: string): void {
  if (connectionId === undefined) lastSync.clear()
  else lastSync.delete(connectionId)
}

/**
 * Add to every vDC of `connectionId` the cluster nodes it does not list yet.
 * Returns how many (vDC, node) rows were added.
 */
export async function syncVdcNodesWithCluster(
  connectionId: string,
  clusterNodes: readonly string[],
  now: () => number = Date.now,
): Promise<number> {
  const names = [...new Set(clusterNodes.filter(n => typeof n === 'string' && n !== ''))].sort((a, b) => a.localeCompare(b))

  if (names.length === 0) return 0

  const key = names.join('\n')
  const memo = lastSync.get(connectionId)

  if (memo && memo.key === key && now() - memo.at < VDC_NODE_SYNC_RECHECK_MS) return 0

  const vdcs = await prisma.vdc.findMany({
    where: { connectionId },
    select: { id: true, tenantId: true, nodes: { select: { nodeName: true } } },
  })

  const rows: Array<{ id: string; vdcId: string; nodeName: string }> = []
  const tenants = new Set<string>()

  for (const vdc of vdcs) {
    const held = new Set(vdc.nodes.map(n => n.nodeName))

    for (const nodeName of names) {
      if (held.has(nodeName)) continue
      rows.push({ id: randomUUID(), vdcId: vdc.id, nodeName })
      tenants.add(vdc.tenantId)
    }
  }

  if (rows.length > 0) {
    await prisma.vdcNode.createMany({ data: rows, skipDuplicates: true })

    for (const tenantId of tenants) clearVdcScopeCache(tenantId)

    console.info(
      `[vdc] cluster ${connectionId}: ${rows.length} node(s) added to its vDCs (${[...new Set(rows.map(r => r.nodeName))].join(', ')})`,
    )
  }

  lastSync.set(connectionId, { key, at: now() })

  return rows.length
}
