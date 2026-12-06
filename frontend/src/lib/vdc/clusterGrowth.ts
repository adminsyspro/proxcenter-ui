/**
 * What Proxmox holds for a vDC follows a node that joins its cluster.
 *
 * A vDC covers its whole cluster (./nodeSync adds the node to its list), but
 * two things written in Proxmox when the vDC was set up date from that day:
 * the peers of its VXLAN zone, and the node list of the backup storage of the
 * tenant. A guest placed on the new node would be cut from the tenant network
 * and could not be backed up. Until this has run, the placement keeps tenant
 * guests away from such a node (./placement).
 *
 * Both writes only ever ADD: a peer, a node. A peer or an MTU set by hand on
 * the zone stays, a zone that is gone is not recreated, and a zone whose
 * peers the provider listed (`peers` and `transport` modes) is not touched:
 * its addresses cannot be guessed. The "Sync zone" action of the vDC remains
 * the way to bring a zone back to its stored definition.
 *
 * Adding a peer needs an SDN apply, which applies everything staged on the
 * cluster. Nothing is written while a zone, a VNet, a subnet, a controller or
 * a fabric change of someone else awaits its apply: an unattended run must
 * not push it for them. Peers this module staged itself, in a run that could
 * not apply, are applied by the next one.
 *
 * Cost of a pass: one /cluster/status, one read per zone and per managed
 * storage, and for a vDC on a stretched tenant network one /cluster/status
 * of each other cluster of that network. A cluster already in step stops
 * there, once per process start. When a zone lacks a node: the staged
 * changes are read (three lists, one read per VNet, the fabrics), then one
 * write per zone and per storage, and ONE SDN apply for the cluster.
 */
import { prisma } from '@/lib/db/prisma'
import { pveFetch } from '@/lib/proxmox/client'

import { applySdn, readZonePve, updateZone } from './sdn'
import { connectionOf, memberPeersForVdc, withMemberPeers } from './stretchPeers'
import { effectiveZoneConfig } from './transportOps'
import { normalizeIp, transportFromRow, zoneConfigFor } from './transport'

export type GrowthOutcome = 'done' | 'retry'

/** Follow-ups of one cluster that asked to come back, before giving up. */
export const CLUSTER_GROWTH_MAX_ATTEMPTS = 6

/**
 * A follow-up that has not ended after this long is given up as lost, so the
 * next sync starts another one. The longest legitimate wait is the SDN apply
 * (two minutes, ./sdn).
 */
export const CLUSTER_GROWTH_RUN_TIMEOUT_MS = 5 * 60_000

type ClusterNode = { name: string; ip: string }

async function readClusterNodes(conn: unknown): Promise<ClusterNode[]> {
  const entries = await pveFetch<any[]>(conn as any, '/cluster/status')

  return (Array.isArray(entries) ? entries : [])
    .filter(e => e?.type === 'node' && typeof e?.name === 'string' && e.name !== '')
    .map(e => ({ name: e.name as string, ip: String(e.ip ?? '') }))
}

const sameIp = (ip: string): string => normalizeIp(ip) ?? ip

/**
 * Whether a change of someone else is staged on the cluster: a zone (other
 * than `ownZones`, which only carry peers this module staged), a VNet, a
 * subnet, a controller or a fabric. A subnet change does not show on its
 * VNet, hence one read per VNet; fabrics only exist from PVE 9.
 */
async function hasForeignStagedChange(conn: unknown, ownZones: ReadonlySet<string>): Promise<boolean> {
  const [zones, vnets, controllers] = await Promise.all(
    ['zones', 'vnets', 'controllers'].map(kind => pveFetch<any[]>(conn as any, `/cluster/sdn/${kind}?pending=1`)),
  )
  const rows = (list: unknown): any[] => (Array.isArray(list) ? list : [])

  if (rows(zones).some(z => !!z?.state && !ownZones.has(String(z?.zone ?? '')))) return true
  if ([...rows(vnets), ...rows(controllers)].some(r => !!r?.state)) return true

  for (const vnet of rows(vnets)) {
    if (typeof vnet?.vnet !== 'string' || vnet.vnet === '') continue
    const subnets = await pveFetch<any[]>(conn as any, `/cluster/sdn/vnets/${encodeURIComponent(vnet.vnet)}/subnets?pending=1`)
    if (rows(subnets).some(r => !!r?.state)) return true
  }

  let fabrics: any
  try {
    fabrics = await pveFetch<any>(conn as any, '/cluster/sdn/fabrics/all?pending=1')
  } catch (err: any) {
    // Only "this Proxmox has no fabrics" reads as nothing staged; a cluster
    // that has them and could not be read is not written to.
    if (/^PVE (400|404|501)\b/.test(String(err?.message ?? ''))) return false
    throw err
  }

  return [...rows(fabrics?.fabrics), ...rows(fabrics?.nodes)].some(r => !!r?.state)
}

type LackingZone = {
  zoneName: string
  /** The peer list to write, or null when the missing peers are already staged. */
  write: string[] | null
  mtu: number | null
  /** The staged change of the zone only adds addresses this module wants: its own, left by a run that could not apply. */
  ownStaged: boolean
}

/**
 * The cluster-mode VXLAN zones whose RUNNING peers lack a node address. A
 * zone is judged on what runs, not on what is staged: peers left staged by a
 * run whose apply failed still have to be applied.
 */
async function zonesLackingPeers(conn: unknown, connectionId: string, clusterIps: string[]): Promise<{ lacking: LackingZone[]; unread: number }> {
  const vdcs = await prisma.vdc.findMany({
    where: { connectionId, sdnZoneName: { not: null } },
    select: {
      id: true, connectionId: true, sdnZoneName: true, slug: true,
      vxlanTransportMode: true, vxlanPeers: true, vxlanMtu: true,
      transportVlanId: true, transportDevice: true, transportCidr: true, transportNodeAddresses: true,
    },
  })

  const lacking: LackingZone[] = []
  let unread = 0
  for (const vdc of vdcs) {
    // The stored mode, not the parsed one: a row that does not parse degrades
    // to cluster mode for display, and must not be rewritten on that basis.
    if ((vdc.vxlanTransportMode ?? 'cluster') !== 'cluster' || !vdc.sdnZoneName) continue
    const transport = transportFromRow(vdc)

    const live = await readZonePve(conn, vdc.sdnZoneName)
    if (live?.type !== 'vxlan') continue

    // The other members of a stretched tenant network sit on other clusters:
    // one of them out of reach must not hold back the zones of this cluster.
    let memberPeers: string[]
    try {
      memberPeers = await memberPeersForVdc(vdc.id)
    } catch (err: any) {
      console.warn(`[vdc] cluster ${connectionId}: zone ${vdc.sdnZoneName} left for later, its stretched network could not be read: ${err?.message}`)
      unread += 1
      continue
    }

    const wanted = withMemberPeers(zoneConfigFor(transport, clusterIps), memberPeers).peers
    const running = new Set(live.peers.map(sameIp))
    if (wanted.every(p => running.has(sameIp(p)))) continue

    const staged = effectiveZoneConfig(live)
    const held = new Set(staged.peers.map(sameIp))
    const missing = wanted.filter(p => !held.has(sameIp(p)))
    const pendingKeys = Object.keys(live.pending ?? {})
    // Peers staged by someone else (one removed, a foreign one added) are not
    // this module's: only wanted addresses on top of the running list are.
    const wantedSet = new Set(wanted.map(sameIp))
    const onlyAddsWanted = [...running].every(p => held.has(p)) && [...held].every(p => running.has(p) || wantedSet.has(p))
    lacking.push({
      zoneName: vdc.sdnZoneName,
      write: missing.length > 0 ? [...staged.peers, ...missing] : null,
      mtu: staged.mtu,
      ownStaged: live.state === 'changed' && pendingKeys.length > 0 && pendingKeys.every(k => k === 'peers') && onlyAddsWanted,
    })
  }

  return { lacking, unread }
}

async function extendZonePeers(conn: unknown, connectionId: string, clusterIps: string[]): Promise<GrowthOutcome> {
  if (clusterIps.length === 0) return 'retry'

  const { lacking, unread } = await zonesLackingPeers(conn, connectionId, clusterIps)
  const rest: GrowthOutcome = unread > 0 ? 'retry' : 'done'
  if (lacking.length === 0) return rest

  const ownZones = new Set(lacking.filter(z => z.ownStaged).map(z => z.zoneName))
  if (await hasForeignStagedChange(conn, ownZones)) {
    console.warn(
      `[vdc] cluster ${connectionId}: ${lacking.length} vDC zone(s) lack the address of a node, but SDN changes await their apply; nothing written, will come back`,
    )

    return 'retry'
  }

  for (const zone of lacking) {
    if (zone.write) await updateZone(conn, zone.zoneName, { peers: zone.write, mtu: zone.mtu })
  }
  await applySdn(conn)
  console.info(`[vdc] cluster ${connectionId}: node address(es) added to the peers of ${lacking.map(z => z.zoneName).join(', ')}`)

  return rest
}

function isMissingStorage(err: unknown): boolean {
  const msg = String((err as any)?.message ?? '')

  return /\b404\b/.test(msg) || /does not exist/i.test(msg)
}

/** Open one managed backup storage to the vDC nodes it does not list yet. */
async function extendStorageNodes(conn: unknown, storage: string, vdcNodes: string[], clusterNodes: ReadonlySet<string>): Promise<boolean> {
  let config: any
  try {
    config = await pveFetch<any>(conn as any, `/storage/${encodeURIComponent(storage)}`)
  } catch (err) {
    if (isMissingStorage(err)) return false
    throw err
  }

  // No `nodes` property: the storage is offered to every node already.
  const listed = String(config?.nodes ?? '').split(',').map(n => n.trim()).filter(Boolean)
  if (listed.length === 0) return false

  const held = new Set(listed)
  const missing = vdcNodes.filter(n => clusterNodes.has(n) && !held.has(n))
  if (missing.length === 0) return false

  const body = new URLSearchParams()
  body.append('nodes', [...listed, ...missing].join(','))
  await pveFetch(conn as any, `/storage/${encodeURIComponent(storage)}`, { method: 'PUT', body })

  return true
}

async function extendBackupStorages(conn: unknown, connectionId: string, clusterNodes: ReadonlySet<string>): Promise<GrowthOutcome> {
  const rows = await prisma.vdcPbsPveStorage.findMany({
    where: { pveConnectionId: connectionId, managed: true },
    select: {
      pveStorageName: true,
      vdcPbsNamespace: { select: { vdc: { select: { nodes: { select: { nodeName: true } } } } } },
    },
  })

  let outcome: GrowthOutcome = 'done'
  const opened: string[] = []
  for (const row of rows) {
    const vdcNodes = (row.vdcPbsNamespace?.vdc?.nodes ?? []).map(n => n.nodeName).sort((a, b) => a.localeCompare(b))
    try {
      if (await extendStorageNodes(conn, row.pveStorageName, vdcNodes, clusterNodes)) opened.push(row.pveStorageName)
    } catch (err: any) {
      console.warn(`[vdc] cluster ${connectionId}: backup storage "${row.pveStorageName}" could not be opened to the new node: ${err?.message}`)
      outcome = 'retry'
    }
  }
  if (opened.length > 0) console.info(`[vdc] cluster ${connectionId}: backup storage(s) opened to the new node: ${opened.join(', ')}`)

  return outcome
}

/**
 * Bring the zones and the backup storages of every vDC of `connectionId` in
 * step with its nodes. 'retry' when something could not be read or written,
 * or when staged SDN changes hold the zone write back.
 */
export async function followClusterGrowth(connectionId: string): Promise<GrowthOutcome> {
  let conn: unknown
  let nodes: ClusterNode[]
  try {
    conn = await connectionOf(connectionId)
    nodes = await readClusterNodes(conn)
  } catch (err: any) {
    console.warn(`[vdc] cluster ${connectionId}: could not be read to follow its new nodes: ${err?.message}`)

    return 'retry'
  }

  let zones: GrowthOutcome
  try {
    zones = await extendZonePeers(conn, connectionId, nodes.map(n => n.ip).filter(Boolean))
  } catch (err: any) {
    console.warn(`[vdc] cluster ${connectionId}: vDC zone peers could not be extended: ${err?.message}`)
    zones = 'retry'
  }

  let storages: GrowthOutcome
  try {
    storages = await extendBackupStorages(conn, connectionId, new Set(nodes.map(n => n.name)))
  } catch (err: any) {
    console.warn(`[vdc] cluster ${connectionId}: backup storages could not be extended: ${err?.message}`)
    storages = 'retry'
  }

  return zones === 'done' && storages === 'done' ? 'done' : 'retry'
}

/** Per connection: a follow-up is owed, how many came back, one is running. */
type GrowthState = { owed: boolean; attempts: number; running: boolean }
const states = new Map<string, GrowthState>()

export function resetClusterGrowthState(): void {
  states.clear()
}

/**
 * Called after each node sync of a connection (at most one per
 * VDC_NODE_SYNC_RECHECK_MS). Starts a follow-up, in the background, the first
 * time the process sees the connection, whenever nodes were added, and again
 * at the next sync while the previous one asked to come back.
 */
export function noteClusterNodeSync(
  connectionId: string,
  added: number,
  run: (connectionId: string) => Promise<GrowthOutcome> = followClusterGrowth,
): void {
  let state = states.get(connectionId)
  if (!state) {
    state = { owed: true, attempts: 0, running: false }
    states.set(connectionId, state)
  } else if (added > 0) {
    state.owed = true
    state.attempts = 0
  }
  if (!state.owed || state.running) return

  const current = state
  current.running = true
  current.owed = false

  let settled = false
  const settle = (outcome: GrowthOutcome) => {
    if (settled) return
    settled = true
    clearTimeout(watchdog)
    current.running = false
    if (outcome === 'done') {
      current.attempts = 0

      return
    }
    current.attempts += 1
    if (current.attempts >= CLUSTER_GROWTH_MAX_ATTEMPTS) {
      console.warn(`[vdc] cluster ${connectionId}: gave up following its new nodes after ${current.attempts} attempts; use "Sync zone" on its vDCs`)
      current.attempts = 0
    } else {
      current.owed = true
    }
  }
  const watchdog = setTimeout(() => {
    console.warn(`[vdc] cluster ${connectionId}: the follow-up of its new nodes did not end after ${CLUSTER_GROWTH_RUN_TIMEOUT_MS / 60_000} min, will come back`)
    settle('retry')
  }, CLUSTER_GROWTH_RUN_TIMEOUT_MS)
  watchdog.unref?.()

  void run(connectionId)
    .catch((err: any): GrowthOutcome => {
      console.warn(`[vdc] cluster ${connectionId}: follow-up of its new nodes failed: ${err?.message}`)

      return 'retry'
    })
    .then(settle)
}
