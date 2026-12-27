/**
 * What a NIC of a vDC guest reaches on a shared bridge. Sharing a bridge gives
 * its native VLAN, the VLAN pools give tagged ones, and nothing else does.
 * On a VLAN-aware bridge Proxmox plugs a NIC without `tag=` nor `trunks=` into
 * every VLAN (PVE/Network.pm, bridge_add_interface); `tag=1` plugs it into the
 * native one alone, for the same untagged traffic. The tag is set here, not
 * asked from the tenant: it usually has no right on VLAN tags.
 *
 * A bridge that is not VLAN-aware, or an OVS bridge, has no such setting: `tag=1`
 * would move the NIC to tagged VLAN 1. Its NICs are left as they are and the
 * provider is told when it shares the bridge.
 */

import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'

import { parseBridgeFromNet, validateNetAgainstScope, type AllowedNetwork } from './vnets'

const NET = /^net\d+$/
/** Locks under which Proxmox is still to write the NICs. */
const BEING_WRITTEN = /^(clone|create|rollback)$/
/** The answers of Proxmox to an outdated digest. */
const CHANGED_MEANWHILE = /modified configuration|checksum mismatch/i
export const NATIVE_VLAN = '1'

type Networks = ReadonlyMap<string, AllowedNetwork>
type GuestConfig = Record<string, unknown>

export interface BridgeFacts {
  /** Linux bridges and VNets with VLAN filtering on. */
  vlanAware: ReadonlySet<string>
  /** Every bridge and VNet the node reports. */
  known: ReadonlySet<string>
}

function option(raw: string, key: string): string {
  for (const part of raw.split(',')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim().toLowerCase() === key) return part.slice(eq + 1).trim()
  }
  return ''
}

function without(raw: string, key: string): string {
  return raw.split(',').filter(part => part && part.split('=')[0].trim().toLowerCase() !== key).join(',')
}

function sharedBridgeOf(raw: string, networks: Networks): string | null {
  const bridge = parseBridgeFromNet(raw)
  return bridge && networks.get(bridge)?.kind === 'shared' ? bridge : null
}

/** The shared bridge of a NIC that names no VLAN at all, else null. */
export function openBridgeOf(value: unknown, networks: Networks): string | null {
  const raw = String(value ?? '')
  return option(raw, 'tag') || option(raw, 'trunks') ? null : sharedBridgeOf(raw, networks)
}

function nics(config: GuestConfig): Array<[string, string]> {
  return Object.entries(config ?? {}).filter(([key]) => NET.test(key)).map(([key, value]) => [key, String(value ?? '')])
}

/** The NICs of `config` open to every VLAN, rewritten to keep the native one. */
export function nativeVlanChanges(config: GuestConfig, networks: Networks, facts: BridgeFacts): Record<string, string> {
  const changes: Record<string, string> = {}
  for (const [key, raw] of nics(config)) {
    const bridge = openBridgeOf(raw, networks)
    if (bridge && facts.vlanAware.has(bridge)) changes[key] = `${without(raw, 'tag')},tag=${NATIVE_VLAN}`
  }
  return changes
}

/** The connected NICs of `config` on a network the vDC does not allow, rewritten disconnected. */
export function outOfScopeChanges(config: GuestConfig, networks: Map<string, AllowedNetwork>): Record<string, string> {
  const changes: Record<string, string> = {}
  for (const [key, raw] of nics(config)) {
    if (validateNetAgainstScope(raw, networks).ok || option(raw, 'link_down') === '1') continue
    changes[key] = `${without(raw, 'link_down')},link_down=1`
  }
  return changes
}

/**
 * `config` for the VLAN permission check: the native VLAN reads the same with
 * its tag or without, so neither ProxCenter's own tag nor a client that leaves
 * it out counts as a VLAN change.
 */
export function comparableNics(config: GuestConfig, networks: Networks, facts: BridgeFacts): GuestConfig {
  const comparable = { ...config }
  for (const [key, raw] of nics(config)) {
    const bridge = sharedBridgeOf(raw, networks)
    if (bridge && facts.vlanAware.has(bridge) && option(raw, 'tag') === NATIVE_VLAN) comparable[key] = without(raw, 'tag')
  }
  return comparable
}

/**
 * What brings the NICs of a guest config back inside its vDC: native VLAN only
 * for one that names none, disconnected for one the vDC does not allow (not
 * when `disconnect` is false: the network was then somebody's choice).
 */
export async function nicCorrections(
  conn: ProxmoxClientOptions,
  node: string,
  config: GuestConfig,
  networks: Map<string, AllowedNetwork>,
  disconnect = true,
): Promise<Record<string, string>> {
  const facts = await readBridgeFacts(conn, node, [config], networks)
  return { ...nativeVlanChanges(config, networks, facts), ...(disconnect ? outOfScopeChanges(config, networks) : {}) }
}

/**
 * Limits the NICs a tenant writes, in place. Returns why they cannot be
 * written: the node does not report the shared bridge, so what the NIC would
 * reach there cannot be told.
 */
export function limitWrittenNics(body: GuestConfig, networks: Networks, facts: BridgeFacts): string | null {
  const unknown = unknownBridgeOf(body, networks, facts)
  if (unknown) return `Bridge "${unknown}" is not available on the node of this guest`
  Object.assign(body, nativeVlanChanges(body, networks, facts))
  return null
}

/** The shared bridge of an open NIC the node does not report. */
export function unknownBridgeOf(config: GuestConfig, networks: Networks, facts: BridgeFacts): string | null {
  for (const [, raw] of nics(config)) {
    const bridge = openBridgeOf(raw, networks)
    if (bridge && !facts.known.has(bridge)) return bridge
  }
  return null
}

/**
 * The bridges of `node`, read only when a NIC of `configs` sits on a shared
 * bridge in its native VLAN: one GET, two when the shared network is a VNet.
 * A failed read throws, so no NIC is written on a guess.
 */
export async function readBridgeFacts(
  conn: ProxmoxClientOptions,
  node: string,
  configs: GuestConfig[],
  networks: Networks | null,
): Promise<BridgeFacts> {
  const vlanAware = new Set<string>()
  const known = new Set<string>()
  const wanted = new Set<string>()
  for (const [, raw] of networks ? configs.flatMap(nics) : []) {
    const bridge = option(raw, 'tag') === NATIVE_VLAN ? sharedBridgeOf(raw, networks!) : openBridgeOf(raw, networks!)
    if (bridge) wanted.add(bridge)
  }
  if (wanted.size === 0) return { vlanAware, known }

  await addNodeBridges(conn, node, vlanAware, known)
  if (![...wanted].every(bridge => known.has(bridge))) await addVnets(conn, vlanAware, known)
  return { vlanAware, known }
}

async function addNodeBridges(conn: ProxmoxClientOptions, node: string, vlanAware: Set<string>, known: Set<string>): Promise<void> {
  const ifaces = await pveFetch<any[]>(conn, `/nodes/${encodeURIComponent(node)}/network`)
  for (const ifc of Array.isArray(ifaces) ? ifaces : []) {
    if (ifc?.type !== 'bridge' && ifc?.type !== 'OVSBridge') continue
    known.add(String(ifc.iface))
    if (ifc.type === 'bridge' && Number(ifc.bridge_vlan_aware) === 1) vlanAware.add(String(ifc.iface))
  }
}

async function addVnets(conn: ProxmoxClientOptions, vlanAware: Set<string>, known: Set<string>): Promise<void> {
  const vnets = await pveFetch<any[]>(conn, '/cluster/sdn/vnets')
  for (const vnet of Array.isArray(vnets) ? vnets : []) {
    known.add(String(vnet?.vnet))
    if (Number(vnet?.vlanaware) === 1) vlanAware.add(String(vnet.vnet))
  }
}

/** The bridges and VNets of `node`, for a pass over many guests: two GETs. */
export async function readAllBridgeFacts(conn: ProxmoxClientOptions, node: string): Promise<BridgeFacts & { vnets: ReadonlySet<string> }> {
  const vlanAware = new Set<string>()
  const known = new Set<string>()
  const vnets = new Set<string>()
  await addNodeBridges(conn, node, vlanAware, known)
  await addVnets(conn, vlanAware, vnets)
  return { vlanAware, known: new Set([...known, ...vnets]), vnets }
}

/**
 * Brings the NICs of an existing guest back inside its vDC, for the paths
 * where Proxmox writes them itself (clone, restore, rollback, move). Never
 * throws: the failure is logged and returned.
 */
export async function limitGuestNics(guest: {
  conn: ProxmoxClientOptions
  node: string
  configPath: string
  networks: Map<string, AllowedNetwork>
  logTag: string
  disconnect?: boolean
}, attempts = 5): Promise<string | undefined> {
  const { conn, node, configPath, networks, logTag, disconnect = true } = guest
  try {
    const config = await pveFetch<GuestConfig>(conn, configPath)
    if (BEING_WRITTEN.test(String(config?.lock ?? ''))) throw new Error(`the guest is locked (${config.lock})`)
    const changes = await nicCorrections(conn, node, config, networks, disconnect)
    if (Object.keys(changes).length === 0) return undefined
    await pveFetch(conn, configPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...changes, ...(config.digest ? { digest: String(config.digest) } : {}) }).toString(),
    })
    return undefined
  } catch (err: any) {
    const reason = String(err?.message ?? err).replace(/[\r\n]+/g, ' ')
    // Changed since it was read (another correction, an edit): read it again.
    if (attempts > 1 && CHANGED_MEANWHILE.test(reason)) return limitGuestNics(guest, attempts - 1)
    console.error(`${logTag} shared bridge NICs not limited: ${reason}`)
    return reason
  }
}
