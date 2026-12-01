// src/lib/sdn/zones.ts
// Provider-side SDN zones of a cluster (issue #1491): Simple, VLAN and VXLAN.
//
// EVPN zones are declared from Settings > Virtual Datacenters > EVPN zones,
// which also binds their controller; this module does not create them. Every
// change is staged in Proxmox and only reaches the nodes on an SDN apply.

import { isIP } from 'node:net'

import { SdnInputError } from './errors'

export const EDITABLE_ZONE_TYPES = ['simple', 'vlan', 'vxlan'] as const
export type EditableZoneType = (typeof EDITABLE_ZONE_TYPES)[number]

/** PVE ids of zones and VNets: 8 characters at most; lowercase like the rest of ProxCenter. */
export const SDN_ID_REGEX = /^[a-z][a-z0-9]{0,6}[a-z0-9]$/
const IFACE_REGEX = /^[a-zA-Z][a-zA-Z0-9_.-]{0,14}$/
const NODE_REGEX = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/
const MTU_MIN = 1280
const MTU_MAX = 65520

export interface ZoneInput {
  zone?: unknown
  type?: unknown
  nodes?: unknown
  mtu?: unknown
  ipam?: unknown
  dhcp?: unknown
  bridge?: unknown
  peers?: unknown
}

export function isEditableZoneType(t: unknown): t is EditableZoneType {
  return typeof t === 'string' && (EDITABLE_ZONE_TYPES as readonly string[]).includes(t)
}

function listOf(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(x => String(x ?? '').trim()).filter(Boolean)
  if (typeof v === 'string') return v.split(/[\s,;]+/).map(x => x.trim()).filter(Boolean)
  return []
}

function isBlank(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '')
}

export function parseZoneId(v: unknown): string {
  const id = typeof v === 'string' ? v.trim() : ''
  if (!SDN_ID_REGEX.test(id)) {
    throw new SdnInputError('Zone ID: 2 to 8 lowercase letters or digits, starting with a letter.')
  }
  return id
}

function parseNodes(v: unknown): string[] {
  const nodes = [...new Set(listOf(v))]
  for (const n of nodes) {
    if (!NODE_REGEX.test(n)) throw new SdnInputError(`Nodes: "${n}" is not a node name.`)
  }
  return nodes
}

function parseMtu(v: unknown): number | null {
  if (isBlank(v)) return null
  const n = Number(v)
  if (!Number.isInteger(n) || n < MTU_MIN || n > MTU_MAX) {
    throw new SdnInputError(`MTU: an integer between ${MTU_MIN} and ${MTU_MAX}, or empty for the Proxmox default.`)
  }
  return n
}

function parseIpam(v: unknown): string | null {
  if (isBlank(v)) return null
  const s = String(v).trim()
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(s)) throw new SdnInputError('IPAM: not an IPAM id.')
  return s
}

function parsePeers(v: unknown): string[] {
  const peers = [...new Set(listOf(v))]
  for (const p of peers) {
    if (!isIP(p)) throw new SdnInputError(`Peers: "${p}" is not an IP address.`)
  }
  return peers
}

/**
 * PVE parameters of a zone write. On create every field the type needs is
 * required; on update a field left empty is cleared through `delete`, and the
 * type of the existing zone decides which fields apply.
 */
export function buildZoneParams(input: ZoneInput, mode: 'create' | 'update', currentType?: string): URLSearchParams {
  const type = mode === 'create' ? input.type : currentType
  if (!isEditableZoneType(type)) {
    throw new SdnInputError(mode === 'create'
      ? 'Type: Simple, VLAN or VXLAN. EVPN zones are declared from Settings > Virtual Datacenters > EVPN zones.'
      : 'This zone type is managed in Proxmox.')
  }

  const params = new URLSearchParams()
  const clear: string[] = []
  if (mode === 'create') {
    params.set('zone', parseZoneId(input.zone))
    params.set('type', type)
  }

  const set = (key: string, value: string | null) => {
    if (value !== null && value !== '') params.set(key, value)
    else if (mode === 'update') clear.push(key)
  }

  const nodes = parseNodes(input.nodes)
  set('nodes', nodes.length > 0 ? nodes.join(',') : null)
  const mtu = parseMtu(input.mtu)
  set('mtu', mtu === null ? null : String(mtu))
  const ipam = parseIpam(input.ipam)
  set('ipam', ipam)

  if (type === 'simple') {
    const dhcp = input.dhcp === true || input.dhcp === 'dnsmasq'
    if (dhcp && !ipam) throw new SdnInputError('DHCP needs an IPAM: select the pve IPAM.')
    set('dhcp', dhcp ? 'dnsmasq' : null)
  } else if (input.dhcp === true) {
    throw new SdnInputError('DHCP is only available on a Simple zone.')
  }

  if (type === 'vlan') {
    const bridge = typeof input.bridge === 'string' ? input.bridge.trim() : ''
    if (!IFACE_REGEX.test(bridge)) throw new SdnInputError('Bridge: select the bridge that carries the VLANs.')
    params.set('bridge', bridge)
  }

  if (type === 'vxlan') {
    const peers = parsePeers(input.peers)
    if (peers.length === 0) throw new SdnInputError('Peers: at least one address, usually every node of the cluster.')
    params.set('peers', peers.join(','))
  }

  if (clear.length > 0) params.set('delete', clear.join(','))
  return params
}
