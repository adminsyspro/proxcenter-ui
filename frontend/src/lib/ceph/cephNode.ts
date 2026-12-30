import { pickOnlineNode } from '@/lib/ceph/nodeNoout'
import { resolvePveNode } from '@/lib/ceph/osdTable'
import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'

/*
   The node a /nodes/{node}/ceph/* read is sent to (ui#1617). PVE runs such a
   read on that node and first checks that ceph-mon is installed there: a node
   that only consumes Ceph (client packages, RBD storage) answers
   "binary not installed: /usr/bin/ceph-mon" to every one of them, the cluster
   log included. Picking the first online node therefore failed whenever that
   node was a client, and at random, since PVE lists /nodes in no fixed order.

   PVE knows which nodes have ceph-mon: pvestatd broadcasts a node's Ceph
   version only once ceph-mon is installed and configured there, and
   /cluster/ceph/metadata?scope=versions returns that list from any node,
   in a few hundred bytes. A client node never appears in it. The list is
   never pruned, though: a node that lost ceph-mon stays listed, so a read
   that PVE refuses for that reason moves on to the next listed node.
*/

/** The refusal of PVE on a node without ceph-mon, or with Ceph not set up on it. */
const NO_CEPH_MON = /binary not installed: \S*ceph-mon|pveceph configuration not initialized/

export function isNoCephMonError(e: unknown): boolean {
  return NO_CEPH_MON.test(e instanceof Error ? e.message : String(e ?? ''))
}

interface PveNodeRow { node?: unknown; status?: unknown }

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })

/** The online nodes of a /nodes answer, sorted by name. */
export function onlineNodes(nodes: readonly PveNodeRow[] | null | undefined): string[] {
  return (Array.isArray(nodes) ? nodes : [])
    .filter(n => n?.status === 'online' && typeof n.node === 'string')
    .map(n => n.node as string)
    .sort(byName)
}

/** The nodes `scope=versions` lists, or null when the answer carries no list. */
export function versionNodes(versions: unknown): Set<string> | null {
  const node = (versions as { node?: unknown } | null)?.node

  return node && typeof node === 'object' && !Array.isArray(node) ? new Set(Object.keys(node)) : null
}

/**
 * The nodes to send a /nodes/{node}/ceph/* read to, in the order to try them:
 * the online nodes that have ceph-mon, sorted by name. When PVE gives no such
 * list, or none of its nodes is online, one node alone as before (the first
 * online one, else the first listed): a cluster without Ceph is still asked
 * once, not once per node.
 */
export function cephNodeOrder(nodes: readonly PveNodeRow[] | null | undefined, versions: unknown): string[] {
  const online = onlineNodes(nodes)
  const able = versionNodes(versions)
  const withMon = able ? online.filter(n => able.has(n)) : []

  if (withMon.length > 0) return withMon
  if (online.length > 0) return online.slice(0, 1)
  const listed = (Array.isArray(nodes) ? nodes : []).find(n => typeof n?.node === 'string')

  return listed ? [listed.node as string] : []
}

/** /nodes, and the order of the nodes a Ceph read goes to: two cluster-level reads in parallel. */
export async function readCephNodeOrder(conn: ProxmoxClientOptions): Promise<{ nodes: PveNodeRow[]; order: string[] }> {
  const [nodes, versions] = await Promise.all([
    pveFetch<PveNodeRow[]>(conn, '/nodes'),
    // A PVE without this scope, or a token that may not read it: the order of before.
    pveFetch<unknown>(conn, '/cluster/ceph/metadata?scope=versions').catch(() => null),
  ])
  const rows = Array.isArray(nodes) ? nodes : []

  return { nodes: rows, order: cephNodeOrder(rows, versions) }
}

/**
 * Runs `read` on the first node of `order`, and on the next one only when PVE
 * refused for want of ceph-mon on that node. Any other error stops there and
 * is thrown, as before. `skipped` lists the nodes PVE refused.
 */
export async function onCephNode<T>(order: readonly string[], read: (node: string) => Promise<T>): Promise<{ node: string; value: T; skipped: string[] }> {
  const skipped: string[] = []
  let refusal: unknown = new Error('No online node')

  for (const node of order) {
    try {
      return { node, value: await read(node), skipped }
    } catch (e) {
      if (!isNoCephMonError(e)) throw e
      skipped.push(node)
      refusal = e
    }
  }

  throw refusal
}

export interface CephDetection {
  hasCeph: boolean
  /** The node asked, null when no node could be. */
  node: string | null
  /** Why the Ceph status could not be read, when it could not. */
  error?: string
}

/**
 * Whether the cluster runs Ceph: a Ceph status read on a node that has
 * ceph-mon, where the first online node, a Ceph client, would have had the
 * cluster recorded without Ceph. Null when the nodes cannot be listed.
 */
export async function detectCeph(conn: ProxmoxClientOptions): Promise<CephDetection | null> {
  let order: string[]

  try {
    ({ order } = await readCephNodeOrder(conn))
  } catch {
    return null
  }

  if (order.length === 0) return { hasCeph: false, node: null }

  try {
    const read = await onCephNode(order, node => pveFetch<{ health?: unknown } | null>(conn, `/nodes/${encodeURIComponent(node)}/ceph/status`))

    return { hasCeph: !!read.value?.health, node: read.node }
  } catch (e) {
    return { hasCeph: false, node: order[0], error: e instanceof Error ? e.message : String(e) }
  }
}

/** The nodes that have ceph-mon, as `scope=versions` lists them; null when PVE gives no list. */
export async function readCephMonNodes(conn: ProxmoxClientOptions): Promise<Set<string> | null> {
  return versionNodes(await pveFetch<unknown>(conn, '/cluster/ceph/metadata?scope=versions').catch(() => null))
}

/**
 * `pickOnlineNode` for a /nodes/{node}/ceph/* call: the preferred node while
 * it is online, as before and without any other read; else an online node
 * that has ceph-mon, which takes one read of `scope=versions`.
 */
export async function pickCephNode(conn: ProxmoxClientOptions, clusterStatus: unknown, preferred = ''): Promise<string | null> {
  const plain = pickOnlineNode(clusterStatus, preferred)
  if (plain === null || (preferred !== '' && plain === preferred)) return plain

  return pickOnlineNode(clusterStatus, preferred, await readCephMonNodes(conn))
}

/**
 * The online nodes that carry a monitor, from the monmap of a `ceph status`
 * the caller already holds: a monitor is named after its node by pveceph,
 * matched tolerantly (short name against FQDN) as the OSD hosts are.
 */
export function monitorNodes(cephStatus: unknown, nodes: readonly PveNodeRow[] | null | undefined): string[] {
  const mons = (cephStatus as { monmap?: { mons?: { name?: unknown }[] } } | null)?.monmap?.mons
  const online = onlineNodes(nodes)
  const found = new Set<string>()

  for (const m of Array.isArray(mons) ? mons : []) {
    const node = typeof m?.name === 'string' ? resolvePveNode(m.name, online) : null
    if (node) found.add(node)
  }

  return online.filter(n => found.has(n))
}

/** The online nodes of a /cluster/status answer, as /nodes rows. */
function onlineRowsOf(clusterStatus: unknown): PveNodeRow[] {
  return (Array.isArray(clusterStatus) ? clusterStatus : [])
    .filter((r: any) => r?.type === 'node' && (r.online === 1 || r.online === true) && typeof r.name === 'string')
    .map((r: any) => ({ node: r.name as string, status: 'online' }))
}

/**
 * `cephNodeOrder` for a caller that holds /cluster/status rather than /nodes:
 * the online nodes with ceph-mon, else the first online node; none when no
 * node is online. One read of scope=versions.
 */
export async function cephNodeOrderOf(conn: ProxmoxClientOptions, clusterStatus: unknown): Promise<string[]> {
  const rows = onlineRowsOf(clusterStatus)
  if (rows.length === 0) return []

  return cephNodeOrder(rows, await pveFetch<unknown>(conn, '/cluster/ceph/metadata?scope=versions').catch(() => null))
}
