import { NextResponse } from 'next/server'

import { cephNodeOrderOf, onCephNode } from '@/lib/ceph/cephNode'
import { cephConnection, checkCephWrite, NO_ONLINE_NODE, provisionError } from '@/lib/ceph/provisionRoute'
import { addressBesideMonitors, latencyTimeoutMs, monitorAddresses, parseSiteLatency, siteLatencyCommand } from '@/lib/ceph/siteLatency'
import { readPoolDefaults } from '@/lib/ceph/poolDefaults'
import { MAX_NODES_PER_SITE, type LatencyPair, type LatencyReading, type StretchReading, type TieReading } from '@/lib/ceph/stretchReadiness'
import { denyIaasTenantCeph } from '@/lib/ceph/tenantGuard'
import { corosyncAddresses, corosyncLinks, guestStoragesOn, resourcesAllowedOn, type NodeAffinityRule, type StorageRow } from '@/lib/ceph/tieBreaker'
import type { PveConn } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'
import { filterVmsByPermission, getRBACContext, PERMISSIONS } from '@/lib/rbac'
import { executeSSH } from '@/lib/ssh/exec'
import { resolveNodeSshEndpoint } from '@/lib/ssh/node-endpoint'
import { verifyNodeTarget } from '@/lib/ssh/verify-node-target'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/*
   What the stretch cluster check needs beyond the inventory and the CRUSH map the page already
   holds: the default size of the pools, the round trip between the sites and to the tie-breaker, the
   links of Corosync and what could run on the tie-breaker. Read when the administrator runs the
   check, never polled, and read only: a handful of PVE reads, then one SSH session on at most three
   nodes of the first site and two on the tie-breaker, each pinging at most three nodes. The addresses
   pinged come from PVE, never from the request, which only names nodes of the cluster.
*/

type Ctx = { params: Promise<{ id: string }> }
type StatusRow = { type?: string; name?: string; online?: number | boolean }
type GuestRow = { node?: string; type?: string; vmid?: number; name?: string; tags?: string; pool?: string }
type Peer = { node: string; address: string }
type Answer = { pairs: LatencyPair[]; error: string | null }

const messageOf = (e: unknown) => (e instanceof Error && e.message ? e.message : 'SSH command failed')

const namesOf = (req: Request, key: string) => (new URL(req.url).searchParams.get(key) ?? '').split(',').filter(Boolean)

const locate = (nodes: string[], addresses: Map<string, string>): Peer[] => nodes.flatMap(node => {
  const address = addresses.get(node)

  return address ? [{ node, address }] : []
})

/** One SSH session on a node, which pings each peer. */
async function ping(id: string, conn: PveConn, node: string, peers: Peer[]): Promise<Answer> {
  try {
    const target = await resolveNodeSshEndpoint(conn, node)
    // Another node in its place would credit it with a path it does not have.
    const check = await verifyNodeTarget(id, conn, node, target)

    if (check.ok === false) return { pairs: [], error: check.error ?? 'wrong node' }

    const addresses = peers.map(p => p.address)
    const result = await executeSSH(id, target, siteLatencyCommand(addresses), latencyTimeoutMs(addresses.length), { op: 'ceph.site-latency', readOnly: true, asAccount: true })

    if (!result.success) return { pairs: [], error: result.error ?? 'SSH command failed' }

    const measured = parseSiteLatency(result.output ?? '', addresses)
    const pairs = peers.flatMap(p => {
      const m = measured.get(p.address)

      return m ? [{ from: node, to: p.node, ...m }] : []
    })

    return { pairs, error: null }
  } catch (e) {
    return { pairs: [], error: messageOf(e) }
  }
}

/** What several sessions said: every figure there is, else the reason that helps most. */
function gather(answers: Answer[]): LatencyReading {
  const pairs = answers.flatMap(a => a.pairs)

  if (pairs.length > 0) return { pairs, error: null }

  const said = (text: RegExp) => answers.some(a => text.test(a.error ?? ''))

  if (said(/SSH not enabled/i)) return { pairs: [], error: 'ssh-disabled' }

  return { pairs: [], error: said(/host key/i) ? 'ssh-host-key' : 'ssh-failed' }
}

/** Between the sites, on the network of the Ceph monitors. */
async function measureSites(id: string, conn: PveConn, from: string[], to: string[], monitors: Map<string, string>): Promise<LatencyReading> {
  const located = await Promise.all(to.map(async node => ({
    node,
    address: monitors.get(node) ?? addressBesideMonitors(await pveFetch<unknown>(conn, `/nodes/${encodeURIComponent(node)}/network`).catch(() => null), monitors.values()),
  })))
  const peers = located.filter((p): p is Peer => p.address !== null)

  if (from.length === 0 || peers.length === 0) return { pairs: [], error: 'no-address' }

  return gather(await Promise.all(from.map(node => ping(id, conn, node, peers))))
}

/** From the tie-breaker to each site, on the network of Corosync, where its vote travels. */
async function measureTie(id: string, conn: PveConn, tie: string, sites: Peer[][]): Promise<LatencyReading> {
  const asked = sites.filter(peers => peers.length > 0)

  if (asked.length === 0) return { pairs: [], error: 'no-address' }

  return gather(await Promise.all(asked.map(peers => ping(id, conn, tie, peers))))
}

/** The guests by name, or by number for those the user may not see: that one runs there matters more than which. */
async function guestNames(id: string, guests: GuestRow[]): Promise<string[]> {
  const rbac = guests.length > 0 ? await getRBACContext() : null
  const rows = guests.map(g => ({ ...g, connId: id, vmid: String(g.vmid) }))
  const seen = new Set((rbac ? await filterVmsByPermission(rbac.userId ?? rbac.principal, rows, PERMISSIONS.VM_VIEW, rbac.tenantId) : []).map(g => g.vmid))

  return rows.map(g => (seen.has(g.vmid) && g.name) || g.vmid)
}

/** What runs on the tie-breaker, and what could. A PVE before 9 has no node affinity rules: its HA resources are then not judged. */
async function readTie(id: string, conn: PveConn, node: string, inCluster: boolean): Promise<TieReading> {
  // A monitor on a host outside the PVE cluster runs none of its guests.
  if (!inCluster) return { node, guests: [], resources: [], storages: [] }

  const rows = <T>(path: string) => pveFetch<T[] | null>(conn, path).then(v => (Array.isArray(v) ? v : []), () => null)
  const [guests, resources, rules, storages] = await Promise.all([
    rows<GuestRow>('/cluster/resources?type=vm'),
    rows<{ sid?: string }>('/cluster/ha/resources'),
    rows<NodeAffinityRule>('/cluster/ha/rules'),
    rows<StorageRow>('/storage'),
  ])
  const judged = resources?.length === 0 || (resources && rules)

  return {
    node,
    guests: guests && await guestNames(id, guests.filter(g => g.node === node)),
    resources: judged ? resourcesAllowedOn(node, resources ?? [], rules ?? []) : null,
    // PVE always has "local": an empty list is what a token without rights on the storages gets.
    storages: storages?.length ? guestStoragesOn(node, storages) : null,
  }
}

const NO_MONITOR: LatencyReading = { pairs: [], error: 'unread' }

/** The measures under way: the same question asked again meanwhile waits for the same sessions. */
const running = new Map<string, Promise<LatencyReading>>()

function once(question: unknown[], measure: () => Promise<LatencyReading>): Promise<LatencyReading> {
  const key = JSON.stringify(question)
  const current = running.get(key) ?? measure().finally(() => running.delete(key))

  running.set(key, current)

  return current
}

/** GET /api/v1/connections/[id]/ceph/stretch-readiness?a=n1,n2&b=n3,n4&tie=n5 → { data: StretchReading } */
export async function GET(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params
    const denied = await checkCephWrite(id)
    if (denied) return denied
    const cephDenied = await denyIaasTenantCeph()
    if (cephDenied) return cephDenied

    const [a, b, tie] = [namesOf(req, 'a'), namesOf(req, 'b'), namesOf(req, 'tie')]
    if (a.length === 0 || b.length === 0 || a.some(n => b.includes(n)) || tie.some(n => a.includes(n) || b.includes(n))) {
      return NextResponse.json({ error: 'Name the nodes of each site: a and b, and tie, without a node in two of them' }, { status: 400 })
    }

    const gate = await cephConnection(id)
    if (gate.ok === false) return gate.response

    const { conn } = gate
    const status = await pveFetch<StatusRow[]>(conn, '/cluster/status')
    const online = new Set((Array.isArray(status) ? status : []).filter(r => r.type === 'node' && (r.online === 1 || r.online === true)).map(r => String(r.name)))
    const order = await cephNodeOrderOf(conn, status)
    if (order.length === 0) return NO_ONLINE_NODE()

    const [mons, defaults, members] = await Promise.all([
      onCephNode(order, n => pveFetch<unknown>(conn, `/nodes/${encodeURIComponent(n)}/ceph/mon`)).then(r => r.value, () => null),
      readPoolDefaults(conn, order),
      pveFetch<unknown>(conn, '/cluster/config/nodes').catch(() => null),
    ])
    const monitors = monitorAddresses(mons)
    // The nodes with a monitor first: their Ceph address is known for sure.
    const picked = (names: string[]) => [...new Set(names)].filter(n => online.has(n))
      .sort((x, y) => Number(monitors.has(y)) - Number(monitors.has(x)))
      .slice(0, MAX_NODES_PER_SITE)
    const [fromA, toB] = [picked(a), picked(b)]
    const tieNode = picked(tie)[0] ?? tie[0]
    const isNode = status.some(r => r.type === 'node' && r.name === tieNode)
    const corosync = new Map([...monitors, ...corosyncAddresses(members)])
    const [latency, tieLatency, tieReading] = await Promise.all([
      mons === null ? NO_MONITOR : once([id, fromA, toB], () => measureSites(id, conn, fromA, toB, monitors)),
      tieNode === undefined ? null : once([id, tieNode, fromA, toB], () => measureTie(id, conn, tieNode, online.has(tieNode) ? [fromA, toB].map(n => locate(n, corosync)) : [])),
      tieNode === undefined ? null : readTie(id, conn, tieNode, isNode),
    ])
    const data: StretchReading = { defaults, latency, tieLatency, tie: tieReading, links: corosyncLinks(members) }

    return NextResponse.json({ data })
  } catch (e) {
    return provisionError('stretch-readiness', e, 'Failed to check the cluster')
  }
}
