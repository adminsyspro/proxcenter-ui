// src/lib/vdc/placement.ts
// The host a vDC tenant's new guest goes to. Like a cloud tenant, a vDC
// tenant neither sees nor chooses the hosts: the server picks the least
// loaded online node of the vDC, with the score the creation dialogs used to
// compute in the browser (cpu% + 1.5 x ram%, RAM weighted higher because it
// is the harder constraint at provisioning time). One /cluster/resources
// read per decision.
import { NextResponse } from 'next/server'

import { pveFetch } from '@/lib/proxmox/client'

export type PlacementNode = {
  node: string
  status?: string
  cpu?: number
  maxcpu?: number
  mem?: number
  maxmem?: number
  hastate?: string
}

/** No node of the vDC can take a new guest right now (all offline or in maintenance). */
export class PlacementUnavailableError extends Error {
  readonly code = 'VDC_PLACEMENT_UNAVAILABLE'

  constructor() {
    super('No host of this virtual datacenter can take a new guest right now. Please retry in a moment.')
    this.name = 'PlacementUnavailableError'
  }
}

function usable(n: PlacementNode, allowed: ReadonlySet<string>): boolean {
  return n.status === 'online' && n.hastate !== 'maintenance' && (allowed.size === 0 || allowed.has(n.node))
}

function score(n: PlacementNode): number {
  const cpuPct = (Number(n.cpu) || 0) * 100
  const maxmem = Number(n.maxmem) || 0
  const memPct = maxmem > 0 ? ((Number(n.mem) || 0) / maxmem) * 100 : 0

  return cpuPct + 1.5 * memPct
}

/**
 * The least loaded usable node among `nodes` (an empty `allowed` set is the
 * whole cluster), or null. With `storageNodes`, only a node that holds the
 * vDC storage qualifies: a node that joined the cluster may not have it yet.
 */
export function pickPlacementNode(
  nodes: readonly PlacementNode[],
  allowed: ReadonlySet<string>,
  storageNodes?: ReadonlySet<string>,
): string | null {
  const ranked = nodes
    .filter(n => usable(n, allowed) && (storageNodes === undefined || storageNodes.has(n.node)))
    .map(n => ({ node: n.node, score: score(n) }))
    .sort((a, b) => a.score - b.score || a.node.localeCompare(b.node))

  return ranked[0]?.node ?? null
}

/** The names of the nodes that can take a guest now: online, out of maintenance, in the vDC. */
export function usablePlacementNodes(nodes: readonly PlacementNode[], allowed: ReadonlySet<string>): Set<string> {
  return new Set(nodes.filter(n => usable(n, allowed)).map(n => n.node))
}

/** Whether `node` is online, out of maintenance and in the vDC. */
export function isPlacementNodeUsable(nodes: readonly PlacementNode[], allowed: ReadonlySet<string>, node: string): boolean {
  return nodes.some(n => n.node === node && usable(n, allowed))
}

/** The node rows of the cluster resources: the one PVE read a placement costs. */
export async function readPlacementNodes(conn: unknown): Promise<PlacementNode[]> {
  const rows = await pveFetch<any[]>(conn as any, '/cluster/resources?type=node')
  if (!Array.isArray(rows)) throw new Error('unexpected /cluster/resources answer')

  return rows
    .filter(r => typeof r?.node === 'string' && r.node !== '')
    .map(r => ({
      node: r.node,
      status: r.status,
      cpu: r.cpu,
      maxcpu: r.maxcpu,
      mem: r.mem,
      maxmem: r.maxmem,
      hastate: r.hastate,
    }))
}

/** Where each storage of the cluster is available, and its type: one /cluster/resources read. */
export async function readStorageMap(conn: unknown): Promise<Map<string, { type: string; nodes: Set<string> }>> {
  const rows = await pveFetch<any[]>(conn as any, '/cluster/resources?type=storage')
  if (!Array.isArray(rows)) throw new Error('unexpected /cluster/resources answer')

  const map = new Map<string, { type: string; nodes: Set<string> }>()
  for (const r of rows) {
    if (typeof r?.storage !== 'string' || typeof r?.node !== 'string') continue
    const entry = map.get(r.storage) ?? { type: String(r.plugintype ?? ''), nodes: new Set<string>() }
    if (r.status === 'available') entry.nodes.add(r.node)
    map.set(r.storage, entry)
  }

  return map
}

/**
 * The nodes whose address is a peer of the vDC VXLAN zone. The peers of a
 * zone are written when it is created: a node that joined the cluster since
 * is not one of them, and a guest placed on it would be cut from the tenant
 * network. Undefined when it does not apply or cannot be told (no zone, a
 * zone of another type, an unreadable cluster); empty when no node address
 * matches (peers on a dedicated transport network).
 */
export async function readZonePeerNodes(conn: unknown, zoneName: string | null | undefined): Promise<Set<string> | undefined> {
  if (!zoneName) return undefined
  try {
    const zone = await pveFetch<any>(conn as any, `/cluster/sdn/zones/${encodeURIComponent(zoneName)}`)
    if (zone?.type !== 'vxlan') return undefined
    const peers = new Set(String(zone.peers ?? '').split(',').map(p => p.trim()).filter(Boolean))
    const status = await pveFetch<any[]>(conn as any, '/cluster/status')

    return new Set(
      (Array.isArray(status) ? status : [])
        .filter(e => e?.type === 'node' && typeof e?.name === 'string' && peers.has(String(e?.ip ?? '')))
        .map(e => e.name as string),
    )
  } catch {
    return undefined
  }
}

/**
 * `base` narrowed by what else the vDC needs on its host (its storage
 * policies, its backup storage, its network zone). These are preferences: a
 * constraint that could not be determined (undefined or empty), or that would
 * leave no node, is ignored rather than block every creation of the tenant.
 * Pass the nodes that can take a guest as `base`, so that a preference met
 * only by offline nodes is dropped too.
 */
export function narrowNodes(
  base: ReadonlySet<string> | undefined,
  preferred: ReadonlyArray<ReadonlySet<string> | undefined>,
): Set<string> | undefined {
  let current: Set<string> | undefined = base ? new Set(base) : undefined
  for (const set of preferred) {
    if (!set || set.size === 0) continue
    const kept: Set<string> = current ? new Set([...current].filter(n => set.has(n))) : new Set(set)
    if (kept.size > 0) current = kept
  }

  return current
}

/** 503 VDC_PLACEMENT_UNAVAILABLE, the answer when no host can take the guest. */
export function placementUnavailableResponse(): NextResponse {
  const e = new PlacementUnavailableError()

  return NextResponse.json({ error: e.message, code: e.code }, { status: 503 })
}

/**
 * The refusal of a vDC tenant's creation on `node` (already checked to be a
 * vDC node): 503 when it is offline, in HA maintenance or unknown, or when
 * the cluster cannot be read; null when it can take the guest.
 */
export async function vdcPlacementRefusal(conn: unknown, node: string): Promise<NextResponse | null> {
  try {
    const nodes = await readPlacementNodes(conn)

    return isPlacementNodeUsable(nodes, new Set<string>(), node) ? null : placementUnavailableResponse()
  } catch (err: any) {
    console.warn(`[vdc/placement] cluster could not be read: ${err?.message}`)

    return placementUnavailableResponse()
  }
}
