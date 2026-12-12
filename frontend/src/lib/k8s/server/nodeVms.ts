// The Proxmox VM behind each node of a Kubernetes cluster, for the overview's
// history graphs. The mapping recorded when ProxCenter deployed the cluster
// wins; otherwise a VM whose name is the node's (short) name. Never the
// Topology's scan of every VM config: one /cluster/resources per visible
// connection, read side by side and kept a minute (a failure, 30 s).
// Node names come from the cluster, which the caller may have imported: a VM
// is only ever named back when the caller may see it (vm.view on that VM and,
// for an IaaS tenant, inside its vDC), so names cannot probe the provider's VMs.

import { prisma } from '@/lib/db/prisma'
import { pveFetch } from '@/lib/proxmox/client'
import { getConnectionById } from '@/lib/connections/getConnection'
import { getNodeMapping } from '../repository'
import { resolveInfraVisibility } from './infraVisibility'
import { getRBACContext, hasPermission } from '@/lib/rbac'
import { resolveRrdScope } from '@/lib/rbac/rrdScope'
import { guardSessionGuest } from '@/lib/vdc/guestGuard'

export type NodeVmLink = 'recorded' | 'name' | 'none'

export interface NodeVm {
  node: string
  link: NodeVmLink
  connectionId?: string
  connectionName?: string
  pveNode?: string
  vmid?: number
  type?: 'qemu' | 'lxc'
  reason?: 'ambiguous' | 'gone' | 'no_match' | 'no_visibility' | 'forbidden' | 'connection_unavailable'
}

export interface PveGuestRow {
  vmid: number
  name: string
  node: string
  type: 'qemu' | 'lxc'
  /** running, stopped… as /cluster/resources gives it. */
  status?: string
  connectionId: string
  connectionName: string
  /** The PVE pool and tags of the VM, for the backup jobs that select by pool or skip by tag. */
  pool?: string | null
  tags?: string[]
}

const GUESTS_TTL_MS = 60_000
/** A connection that did not answer is not asked again before this. */
const FAILED_TTL_MS = 30_000
const FETCH_TIMEOUT_MS = 10_000
const guestCache = new Map<string, { at: number; rows: PveGuestRow[] | null }>()

export function clearPveGuestCache(): void {
  guestCache.clear()
}

/** "Worker-1.lab.local" and "worker-1" name the same machine. */
function shortName(name: string): string {
  return name.toLowerCase().split('.')[0]
}

function linked(node: string, link: NodeVmLink, g: PveGuestRow): NodeVm {
  return { node, link, connectionId: g.connectionId, connectionName: g.connectionName, pveNode: g.node, vmid: g.vmid, type: g.type }
}

export interface MatchOptions {
  /** The VMs the caller may see; others are never named back. */
  allowed?: (g: PveGuestRow) => boolean
  /** Connections whose guests could not be read. */
  unavailable?: ReadonlySet<string>
  /** Connections the caller may see (all when absent). */
  visible?: ReadonlySet<string>
}

/** The reason a recorded VM is not in the guests read. */
function missingReason(connectionId: string, opts: MatchOptions): NonNullable<NodeVm['reason']> {
  if (opts.unavailable?.has(connectionId)) return 'connection_unavailable'
  if (opts.visible && !opts.visible.has(connectionId)) return 'forbidden'
  return 'gone'
}

/** The VM of each node: the recorded one (where it runs now), else the only VM of the same name the caller may see. */
export function matchNodeVms(
  nodes: string[],
  recorded: { nodeName: string; connectionId: string; vmid: number }[],
  guests: PveGuestRow[],
  opts: MatchOptions = {},
): NodeVm[] {
  const allowed = opts.allowed ?? (() => true)
  const byRecord = new Map(recorded.map(r => [r.nodeName, r]))
  const byName = new Map<string, PveGuestRow[]>()
  for (const g of guests.filter(allowed)) {
    const key = shortName(g.name)
    byName.set(key, [...(byName.get(key) ?? []), g])
  }
  return nodes.map(node => {
    const rec = byRecord.get(node)
    if (rec) {
      const g = guests.find(x => x.connectionId === rec.connectionId && x.vmid === rec.vmid)
      if (!g) return { node, link: 'none', reason: missingReason(rec.connectionId, opts) }
      return allowed(g) ? linked(node, 'recorded', g) : { node, link: 'none', reason: 'forbidden' }
    }
    const same = byName.get(shortName(node)) ?? []
    if (same.length === 1) return linked(node, 'name', same[0])
    return { node, link: 'none', reason: same.length > 1 ? 'ambiguous' : 'no_match' }
  })
}

/** The guests of a connection, or null when it did not answer (remembered FAILED_TTL_MS). */
export async function guestsOf(conn: { id: string; name: string; tenantId: string }): Promise<PveGuestRow[] | null> {
  const hit = guestCache.get(conn.id)
  if (hit && Date.now() - hit.at < (hit.rows ? GUESTS_TTL_MS : FAILED_TTL_MS)) return hit.rows
  let raw: Array<{ vmid?: number; name?: string; node?: string; type?: string; status?: string; template?: number; pool?: string; tags?: string }>
  try {
    const opts = await getConnectionById(conn.id, conn.tenantId)
    raw = await pveFetch(opts, '/cluster/resources?type=vm', {}, { timeoutMs: FETCH_TIMEOUT_MS })
  } catch {
    guestCache.set(conn.id, { at: Date.now(), rows: null })
    return null
  }
  const rows: PveGuestRow[] = []
  for (const g of raw ?? []) {
    // A template never runs a node.
    if (!g?.vmid || !g.node || g.template === 1 || (g.type !== 'qemu' && g.type !== 'lxc')) continue
    rows.push({
      vmid: Number(g.vmid), name: g.name ?? '', node: g.node, type: g.type, status: g.status, connectionId: conn.id, connectionName: conn.name,
      pool: g.pool ?? null, tags: typeof g.tags === 'string' ? g.tags.split(/[;,]/).map(t => t.trim()).filter(Boolean) : [],
    })
  }
  guestCache.set(conn.id, { at: Date.now(), rows })
  return rows
}

/** Whether the session may see this VM: vm.view on it, and the vDC guard for an IaaS tenant. */
export async function sessionCanSee(g: PveGuestRow): Promise<boolean> {
  const rbac = await getRBACContext()
  if (!rbac?.userId) return false
  const scope = resolveRrdScope(g.connectionId, `/nodes/${g.node}/${g.type}/${g.vmid}`)
  if (!scope) return false
  const ok = await hasPermission({ userId: rbac.userId, permission: scope.permission, resourceType: scope.resourceType, resourceId: scope.resourceId, tenantId: rbac.tenantId })
  if (!ok) return false
  const refused = await guardSessionGuest({
    connectionId: g.connectionId, conn: () => getConnectionById(g.connectionId), type: g.type, node: g.node, vmid: String(g.vmid), allowMovedNode: true,
  })
  return refused === null
}

/** The VM behind each of `nodes`, among the Proxmox connections and VMs the caller may see. */
export async function resolveNodeVms(tenantId: string, clusterId: string, nodes: string[]): Promise<{ nodes: NodeVm[] }> {
  const visibility = await resolveInfraVisibility(tenantId)
  if (!visibility.enabled) return { nodes: nodes.map(node => ({ node, link: 'none', reason: 'no_visibility' })) }
  const where = visibility.connectionFilter === null
    ? { type: 'pve' as const }
    : { type: 'pve' as const, id: { in: [...visibility.connectionFilter] } }
  const [connections, recorded] = await Promise.all([
    prisma.connection.findMany({ where, select: { id: true, name: true, tenantId: true } }),
    getNodeMapping(tenantId, clusterId),
  ])
  const read = await Promise.all(connections.map(async conn => ({ id: conn.id, rows: await guestsOf(conn) })))
  const guests = read.flatMap(r => r.rows ?? [])
  const unavailable = new Set(read.filter(r => r.rows === null).map(r => r.id))

  // Only the VMs a node could be matched to are checked: a few per node, not the fleet.
  const names = new Set(nodes.map(shortName))
  const recordedKeys = new Set(recorded.map(r => `${r.connectionId}/${r.vmid}`))
  const key = (g: PveGuestRow) => `${g.connectionId}/${g.vmid}`
  const candidates = guests.filter(g => names.has(shortName(g.name)) || recordedKeys.has(key(g)))
  const verdicts = await Promise.all(candidates.map(async g => ((await sessionCanSee(g)) ? key(g) : null)))
  const seen = new Set(verdicts.filter((k): k is string => k !== null))

  return {
    nodes: matchNodeVms(nodes, recorded, guests, {
      allowed: g => seen.has(key(g)),
      unavailable,
      visible: new Set(connections.map(c => c.id)),
    }),
  }
}
