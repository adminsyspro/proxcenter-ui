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

/** The nodes where `storage` is available, from one /cluster/resources read. */
export async function readStorageNodes(conn: unknown, storage: string): Promise<Set<string>> {
  const rows = await pveFetch<any[]>(conn as any, '/cluster/resources?type=storage')
  if (!Array.isArray(rows)) throw new Error('unexpected /cluster/resources answer')

  return new Set(
    rows
      .filter(r => r?.storage === storage && r?.status === 'available' && typeof r?.node === 'string')
      .map(r => r.node as string),
  )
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
