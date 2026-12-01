// src/lib/sdn/vnets.ts
// Provider VNets and subnets of a cluster (issue #1491).
//
// The tag of a VNet means what its zone says: a VLAN id on VLAN and QinQ
// zones, a VNI on VXLAN and EVPN zones, nothing on a Simple zone. Subnet
// options (gateway, SNAT, DHCP ranges, DNS prefix) are Proxmox's own; whether
// the zone honours them (DHCP needs dnsmasq on the zone, SNAT needs a gateway
// on the node) stays Proxmox's call, as in its own GUI.

import { ipInCidr, parseCidr } from '@/lib/vdc/transport'

import { SdnInputError } from './errors'
import { SDN_ID_REGEX } from './zones'

const ALIAS_REGEX = /^[\w ()*+,\-./:;<=>?@[\]^]{0,256}$/
const DNS_LABEL_REGEX = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/
/** PVE subnet id: `<zone>-<network>-<prefix>`, the network written with dashes for IPv6 colons kept. */
const SUBNET_ID_REGEX = /^[a-z][a-z0-9]{0,7}-[0-9a-fA-F.:]+-\d{1,3}$/

export interface VnetInput {
  vnet?: unknown
  zone?: unknown
  alias?: unknown
  tag?: unknown
  vlanaware?: unknown
}

export interface SubnetInput {
  cidr?: unknown
  gateway?: unknown
  snat?: unknown
  dhcpRanges?: unknown
  dnszoneprefix?: unknown
}

function isBlank(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '')
}

export function parseVnetId(v: unknown): string {
  const id = typeof v === 'string' ? v.trim() : ''
  if (!SDN_ID_REGEX.test(id)) throw new SdnInputError('VNet ID: 2 to 8 lowercase letters or digits, starting with a letter.')
  return id
}

export function parseSubnetId(v: unknown): string {
  const id = typeof v === 'string' ? v.trim() : ''
  if (!SUBNET_ID_REGEX.test(id)) throw new SdnInputError('Not a subnet id.')
  return id
}

/** What the tag of a VNet means in a zone of this type. */
export function tagRule(zoneType: string): { required: boolean; min: number; max: number } | null {
  switch (zoneType) {
    case 'vlan':
    case 'qinq':
      return { required: true, min: 1, max: 4094 }
    case 'vxlan':
    case 'evpn':
      return { required: true, min: 1, max: 16777215 }
    default:
      return null
  }
}

/**
 * PVE parameters of a VNet write. `zoneType` is the type of the VNet's zone,
 * which decides whether a tag is required and its range.
 */
export function buildVnetParams(input: VnetInput, mode: 'create' | 'update', zoneType: string): URLSearchParams {
  const params = new URLSearchParams()
  const clear: string[] = []
  if (mode === 'create') {
    params.set('vnet', parseVnetId(input.vnet))
    const zone = typeof input.zone === 'string' ? input.zone.trim() : ''
    if (!SDN_ID_REGEX.test(zone)) throw new SdnInputError('Zone: select the zone of the VNet.')
    params.set('zone', zone)
  }

  const alias = isBlank(input.alias) ? '' : String(input.alias).trim()
  if (!ALIAS_REGEX.test(alias)) throw new SdnInputError('Alias: up to 256 letters, digits, spaces and common punctuation.')
  if (alias) params.set('alias', alias)
  else if (mode === 'update') clear.push('alias')

  const rule = tagRule(zoneType)
  if (rule) {
    const tag = Number(input.tag)
    if (isBlank(input.tag) || !Number.isInteger(tag) || tag < rule.min || tag > rule.max) {
      throw new SdnInputError(zoneType === 'vxlan' || zoneType === 'evpn'
        ? `Tag: the VNI of the VNet, between ${rule.min} and ${rule.max}.`
        : `Tag: the VLAN id of the VNet, between ${rule.min} and ${rule.max}.`)
    }
    params.set('tag', String(tag))
  } else if (!isBlank(input.tag)) {
    throw new SdnInputError('Tag: a VNet of a Simple zone carries no tag.')
  }

  const vlanaware = input.vlanaware === true || input.vlanaware === 1 || input.vlanaware === '1'
  if (vlanaware && zoneType === 'evpn') throw new SdnInputError('VLAN aware: not available on an EVPN zone.')
  if (vlanaware) params.set('vlanaware', '1')
  else if (mode === 'update') clear.push('vlanaware')

  if (clear.length > 0) params.set('delete', clear.join(','))
  return params
}

function isDnsName(s: string): boolean {
  return s.length <= 253 && s.split('.').every(label => DNS_LABEL_REGEX.test(label))
}

/** `start-end` or `{start, end}` items, each inside the subnet, in PVE's array form. */
function parseDhcpRanges(v: unknown, cidr: NonNullable<ReturnType<typeof parseCidr>>): string[] {
  const items = Array.isArray(v) ? v : isBlank(v) ? [] : String(v).split(/[\n,;]+/)
  const out: string[] = []
  for (const item of items) {
    let start = ''
    let end = ''
    if (item && typeof item === 'object') {
      start = String((item as any).start ?? '').trim()
      end = String((item as any).end ?? '').trim()
    } else {
      const text = String(item ?? '').trim()
      if (!text) continue
      const parts = text.split('-').map(x => x.trim())
      if (parts.length !== 2) throw new SdnInputError(`DHCP range "${text}": write it as first-last address.`)
      start = parts[0]
      end = parts[1]
    }
    if (!start && !end) continue
    if (!ipInCidr(start, cidr) || !ipInCidr(end, cidr)) {
      throw new SdnInputError(`DHCP range "${start}-${end}": both addresses must be inside ${cidr.text}.`)
    }
    out.push(`start-address=${start},end-address=${end}`)
  }
  return out
}

/**
 * PVE parameters of a subnet write. On update the CIDR comes from the
 * existing subnet; a gateway, DNS prefix or DHCP range list sent empty is cleared.
 */
export function buildSubnetParams(input: SubnetInput, mode: 'create' | 'update', currentCidr?: string): URLSearchParams {
  const cidr = parseCidr(String(mode === 'create' ? input.cidr ?? '' : currentCidr ?? ''))
  if (!cidr) throw new SdnInputError('CIDR: a network such as 10.20.0.0/24.')

  const params = new URLSearchParams()
  const clear: string[] = []
  if (mode === 'create') {
    params.set('type', 'subnet')
    params.set('subnet', cidr.text)
  }

  const gateway = isBlank(input.gateway) ? '' : String(input.gateway).trim()
  if (gateway && !ipInCidr(gateway, cidr)) throw new SdnInputError(`Gateway: an address inside ${cidr.text}.`)
  if (gateway) params.set('gateway', gateway)
  else if (mode === 'update') clear.push('gateway')

  const snat = input.snat === true || input.snat === 1 || input.snat === '1'
  if (snat && !gateway) throw new SdnInputError('SNAT needs a gateway.')
  if (snat) params.set('snat', '1')
  else if (mode === 'update') clear.push('snat')

  const ranges = parseDhcpRanges(input.dhcpRanges, cidr)
  for (const r of ranges) params.append('dhcp-range', r)
  if (ranges.length === 0 && mode === 'update') clear.push('dhcp-range')

  const prefix = isBlank(input.dnszoneprefix) ? '' : String(input.dnszoneprefix).trim()
  if (prefix && !isDnsName(prefix)) throw new SdnInputError('DNS zone prefix: a domain name such as tenant.example.')
  if (prefix) params.set('dnszoneprefix', prefix)
  else if (mode === 'update') clear.push('dnszoneprefix')

  if (clear.length > 0) params.set('delete', clear.join(','))
  return params
}

/** DHCP ranges of a subnet as PVE returns them, as `{start, end}`. */
export function readDhcpRanges(v: unknown): Array<{ start: string; end: string }> {
  const items = Array.isArray(v) ? v : []
  const out: Array<{ start: string; end: string }> = []
  for (const item of items) {
    if (item && typeof item === 'object') {
      const start = String((item as any)['start-address'] ?? '')
      const end = String((item as any)['end-address'] ?? '')
      if (start && end) out.push({ start, end })
      continue
    }
    const fields = Object.fromEntries(String(item ?? '').split(',').map(kv => kv.split('=').map(s => s.trim())))
    if (fields['start-address'] && fields['end-address']) out.push({ start: fields['start-address'], end: fields['end-address'] })
  }
  return out
}
