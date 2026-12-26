/**
 * NICs of vDC guests plugged into every VLAN of a bridge, for the provider to
 * review: those written before ProxCenter limited them (see nativeVlan.ts).
 * Nothing changes on its own: one of them may be a trunk the provider gave to
 * a virtual firewall.
 *
 * Read on demand only: one GET per cluster, one per guest of a vDC and two per
 * node, at most READS at a time on a cluster.
 */

import { getConnectionById } from '@/lib/connections/getConnection'
import { prisma } from '@/lib/db/prisma'
import { mapWithConcurrency } from '@/lib/inventory/concurrency'
import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'

import { nativeVlanChanges, openBridgeOf, readAllBridgeFacts } from './nativeVlan'
import { parseBridgeFromNet, type AllowedNetwork } from './vnets'

const READS = 4

type NodeFacts = Awaited<ReturnType<typeof readAllBridgeFacts>>

export interface NicTarget {
  connectionId: string
  vmid: number
  nic: string
}

export interface OpenNic extends NicTarget {
  vdcName: string
  tenantName: string
  guestName: string
  guestType: 'qemu' | 'lxc'
  node: string
  bridge: string
  /** False on a bridge that is not VLAN-aware: only the bridge itself can be changed. */
  fixable: boolean
  /** Limited already, once the guest restarts: it still runs open. */
  restart: boolean
}

interface OpenGuest {
  conn: ProxmoxClientOptions
  configPath: string
  label: string
  digest: string
  nics: OpenNic[]
  changes: Record<string, string>
}

const VDC_SELECT = {
  name: true, connectionId: true, pvePoolName: true,
  tenant: { select: { name: true } },
  vnets: { select: { pveName: true } },
} as const

type VdcRow = Awaited<ReturnType<typeof findVdcs>>[number]

function findVdcs() {
  return prisma.vdc.findMany({ select: VDC_SELECT })
}

function logUnread(label: string, err: any): void {
  console.error("[open-nics] %s not read:", label, String(err?.message ?? err).replace(/[\r\n]+/g, ' '))
}

/**
 * Every bridge of `config` but the VNets of the vDC, seen as shared: a NIC left
 * on a bridge withdrawn from the vDC is open as well.
 */
function bridgesOf(config: Record<string, string>, vdc: VdcRow): Map<string, AllowedNetwork> {
  const own = new Set(vdc.vnets.map(v => v.pveName))
  const bridges = new Map<string, AllowedNetwork>()
  for (const value of Object.values(config)) {
    const bridge = parseBridgeFromNet(value)
    if (bridge && !own.has(bridge)) bridges.set(bridge, { kind: 'shared', vlanRanges: [] })
  }
  return bridges
}

/**
 * The NICs the guest runs, and those it has once its pending changes apply. The
 * cluster listing says too late that a guest was started: not looked at.
 */
function nicsNowAndNext(rows: any[]): { now: Record<string, string>; next: Record<string, string> } {
  const now: Record<string, string> = {}
  const next: Record<string, string> = {}
  for (const row of rows.filter(r => /^net\d+$/.test(String(r?.key)))) {
    if (row.value != null) now[row.key] = String(row.value)
    const after = row.pending ?? row.value
    if (!row.delete && after != null) next[row.key] = String(after)
  }
  return { now, next }
}

/** The bridge of each connected NIC of `config` that names no VLAN. */
function untaggedNics(config: Record<string, string>, bridges: Map<string, AllowedNetwork>): Map<string, string> {
  const found = new Map<string, string>()
  for (const [nic, value] of Object.entries(config)) {
    const bridge = /(^|,)link_down=1(,|$)/.test(value) ? null : openBridgeOf(value, bridges)
    if (bridge) found.set(nic, bridge)
  }
  return found
}

async function readGuest(
  conn: ProxmoxClientOptions, guest: any, vdc: VdcRow, factsOf: (node: string) => Promise<NodeFacts>,
): Promise<OpenGuest | null> {
  const guestPath = `/nodes/${encodeURIComponent(guest.node)}/${guest.type}/${guest.vmid}`
  const answer = await pveFetch<any[]>(conn, `${guestPath}/pending`)
  const rows = Array.isArray(answer) ? answer : []
  const { now, next } = nicsNowAndNext(rows)
  const bridges = new Map([...bridgesOf(now, vdc), ...bridgesOf(next, vdc)])
  const untaggedNext = untaggedNics(next, bridges)
  // What it runs first: a correction that waits for a restart leaves it open.
  const untagged = new Map([...untaggedNics(now, bridges), ...untaggedNext])
  if (untagged.size === 0) return null

  // A VNet only carries its own segment, unless it lets the guest's VLANs through.
  const facts = await factsOf(String(guest.node))
  const open = [...untagged]
    .filter(([, bridge]) => facts.vlanAware.has(bridge) || !facts.vnets.has(bridge))
    .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
  if (open.length === 0) return null
  const changes = nativeVlanChanges(next, bridges, facts)
  return {
    conn, configPath: `${guestPath}/config`, changes,
    label: `${guest.name || guest.type} (${guest.vmid})`,
    digest: String(rows.find(row => row?.key === 'digest')?.value ?? ''),
    nics: open.map(([nic, bridge]) => ({
      vdcName: vdc.name, tenantName: vdc.tenant.name, connectionId: vdc.connectionId,
      vmid: Number(guest.vmid), guestName: String(guest.name ?? ''), guestType: guest.type, node: String(guest.node),
      nic, bridge, fixable: nic in changes, restart: !untaggedNext.has(nic),
    })),
  }
}

/** The open guests of one cluster. What cannot be read is named in `unread`. */
async function readConnection(
  connection: { id: string; name: string; tenantId: string }, vdcs: VdcRow[], vmids: ReadonlySet<number> | null, unread: string[],
): Promise<OpenGuest[]> {
  try {
    const conn = await getConnectionById(connection.id, connection.tenantId)
    const vdcByPool = new Map(vdcs.map(v => [v.pvePoolName, v]))
    const resources = await pveFetch<any[]>(conn, '/cluster/resources?type=vm')
    const guests = (Array.isArray(resources) ? resources : [])
      .filter(g => vdcByPool.has(g?.pool) && (!vmids || vmids.has(Number(g.vmid))))

    // One read per node, shared by its guests.
    const factsByNode = new Map<string, Promise<NodeFacts>>()
    const factsOf = (node: string) => {
      const facts = factsByNode.get(node) ?? readAllBridgeFacts(conn, node)
      factsByNode.set(node, facts)
      return facts
    }

    const read = await mapWithConcurrency(guests, READS, async guest => {
      try {
        return await readGuest(conn, guest, vdcByPool.get(guest.pool)!, factsOf)
      } catch (err) {
        const label = `${guest.name || guest.type} (${guest.vmid})`
        logUnread(label, err)
        unread.push(label)
        return null
      }
    })
    return read.filter(g => g !== null)
  } catch (err) {
    logUnread(connection.name, err)
    unread.push(connection.name)
    return []
  }
}

async function readOpenGuests(targets: NicTarget[] | null, unread: string[]): Promise<OpenGuest[]> {
  const vdcs = await findVdcs()
  const wanted = new Set(targets?.map(t => t.connectionId))
  const ids = [...new Set(vdcs.map(v => v.connectionId))].filter(id => !targets || wanted.has(id))
  if (ids.length === 0) return []
  const connections = await prisma.connection.findMany({
    where: { id: { in: ids } }, select: { id: true, name: true, tenantId: true }, orderBy: { name: 'asc' },
  })
  const read = await Promise.all(connections.map(connection => readConnection(
    connection,
    vdcs.filter(v => v.connectionId === connection.id),
    targets ? new Set(targets.filter(t => t.connectionId === connection.id).map(t => t.vmid)) : null,
    unread,
  )))
  return read.flat()
}

/** The NICs of vDC guests that name no VLAN, on any bridge but a VNet of their vDC. */
export async function listOpenNics(): Promise<{ nics: OpenNic[]; unread: string[] }> {
  const unread: string[] = []
  const guests = await readOpenGuests(null, unread)
  return { nics: guests.flatMap(g => g.nics), unread: unread.sort((a, b) => a.localeCompare(b)) }
}

/** Limits the chosen NICs to the native VLAN, from the config as it is now. */
export async function limitOpenNics(targets: NicTarget[]): Promise<{ limited: number; failed: string[] }> {
  const failed: string[] = []
  const guests = await readOpenGuests(targets, failed)
  const written = await mapWithConcurrency(guests, READS, async guest => {
    const { connectionId, vmid } = guest.nics[0]
    const chosen = new Set(targets.filter(t => t.connectionId === connectionId && t.vmid === vmid).map(t => t.nic))
    const changes = Object.entries(guest.changes).filter(([nic]) => chosen.has(nic))
    if (changes.length === 0) return 0
    try {
      await pveFetch(guest.conn, guest.configPath, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams([...changes, ...(guest.digest ? [['digest', guest.digest]] : [])]).toString(),
      })
      return changes.length
    } catch (err) {
      logUnread(guest.label, err)
      failed.push(guest.label)
      return 0
    }
  })
  return { limited: written.reduce((total, n) => total + n, 0), failed }
}
