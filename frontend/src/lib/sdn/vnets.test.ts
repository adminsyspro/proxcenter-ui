import { describe, expect, it } from 'vitest'

import { SdnInputError } from './errors'
import { buildSubnetParams, buildVnetParams, parseSubnetId, parseVnetId, readDhcpRanges, tagRule } from './vnets'

const entries = (p: URLSearchParams) => [...p.entries()]

describe('VNet ids', () => {
  it('follows the zone id rule', () => {
    expect(parseVnetId('vwan')).toBe('vwan')
    expect(() => parseVnetId('VWAN')).toThrow(SdnInputError)
    expect(() => parseVnetId('v')).toThrow(SdnInputError)
  })

  it('accepts PVE subnet ids, IPv4 and IPv6', () => {
    expect(parseSubnetId('zvx-10.0.0.0-24')).toBe('zvx-10.0.0.0-24')
    expect(parseSubnetId('zvx-fd00::-64')).toBe('zvx-fd00::-64')
    expect(() => parseSubnetId('../zones')).toThrow(SdnInputError)
  })
})

describe('tagRule', () => {
  it('reads the tag as a VLAN id, a VNI or nothing', () => {
    expect(tagRule('vlan')).toEqual({ required: true, min: 1, max: 4094 })
    expect(tagRule('qinq')?.max).toBe(4094)
    expect(tagRule('vxlan')?.max).toBe(16777215)
    expect(tagRule('evpn')?.max).toBe(16777215)
    expect(tagRule('simple')).toBeNull()
  })
})

describe('buildVnetParams', () => {
  it('creates a VLAN VNet with its tag and alias', () => {
    expect(entries(buildVnetParams({ vnet: 'vwan', zone: 'zvl', tag: '200', alias: 'WAN uplink' }, 'create', 'vlan'))).toEqual([
      ['vnet', 'vwan'], ['zone', 'zvl'], ['alias', 'WAN uplink'], ['tag', '200'],
    ])
  })

  it('requires a tag in its range', () => {
    expect(() => buildVnetParams({ vnet: 'v1', zone: 'zvl' }, 'create', 'vlan')).toThrow(/VLAN id/)
    expect(() => buildVnetParams({ vnet: 'v1', zone: 'zvl', tag: 4095 }, 'create', 'vlan')).toThrow(/VLAN id/)
    expect(() => buildVnetParams({ vnet: 'v1', zone: 'zvx', tag: 0 }, 'create', 'vxlan')).toThrow(/VNI/)
    expect(entries(buildVnetParams({ vnet: 'v1', zone: 'zvx', tag: 16777215 }, 'create', 'vxlan'))).toContainEqual(['tag', '16777215'])
  })

  it('refuses a tag on a Simple zone and VLAN awareness on EVPN', () => {
    expect(() => buildVnetParams({ vnet: 'v1', zone: 'zs', tag: 10 }, 'create', 'simple')).toThrow(/carries no tag/)
    expect(() => buildVnetParams({ vnet: 'v1', zone: 'zev', tag: 10, vlanaware: true }, 'create', 'evpn')).toThrow(/VLAN aware/)
  })

  it('requires a zone and a sane alias', () => {
    expect(() => buildVnetParams({ vnet: 'v1' }, 'create', 'simple')).toThrow(/Zone/)
    expect(() => buildVnetParams({ vnet: 'v1', zone: 'zs', alias: 'a{b}' }, 'create', 'simple')).toThrow(/Alias/)
  })

  it('clears the alias and VLAN awareness on update', () => {
    expect(entries(buildVnetParams({ alias: '', tag: 120, vlanaware: false }, 'update', 'vlan'))).toEqual([
      ['tag', '120'], ['delete', 'alias,vlanaware'],
    ])
    expect(entries(buildVnetParams({ alias: 'lan', vlanaware: 1 }, 'update', 'simple'))).toEqual([['alias', 'lan'], ['vlanaware', '1']])
  })
})

describe('buildSubnetParams', () => {
  it('creates a subnet with gateway, SNAT, two DHCP ranges and a DNS prefix', () => {
    const p = buildSubnetParams({
      cidr: '10.149.1.5/24',
      gateway: '10.149.1.1',
      snat: true,
      dhcpRanges: ['10.149.1.100-10.149.1.150', { start: '10.149.1.200', end: '10.149.1.210' }, ''],
      dnszoneprefix: 'tenant.example',
    }, 'create')
    expect(entries(p)).toEqual([
      ['type', 'subnet'],
      ['subnet', '10.149.1.0/24'],
      ['gateway', '10.149.1.1'],
      ['snat', '1'],
      ['dhcp-range', 'start-address=10.149.1.100,end-address=10.149.1.150'],
      ['dhcp-range', 'start-address=10.149.1.200,end-address=10.149.1.210'],
      ['dnszoneprefix', 'tenant.example'],
    ])
  })

  it('accepts ranges as text separated by lines or commas', () => {
    const p = buildSubnetParams({ cidr: '10.0.0.0/24', dhcpRanges: '10.0.0.10-10.0.0.20\n10.0.0.30 - 10.0.0.40' }, 'create')
    expect(p.getAll('dhcp-range')).toHaveLength(2)
  })

  it('handles IPv6', () => {
    const p = buildSubnetParams({ cidr: 'fd00:10::/64', gateway: 'fd00:10::1' }, 'create')
    expect(p.get('subnet')).toBe('fd00:10::/64')
  })

  it('refuses addresses outside the subnet and SNAT without gateway', () => {
    expect(() => buildSubnetParams({ cidr: 'nope' }, 'create')).toThrow(/CIDR/)
    expect(() => buildSubnetParams({ cidr: '10.0.0.0/24', gateway: '10.0.1.1' }, 'create')).toThrow(/Gateway/)
    expect(() => buildSubnetParams({ cidr: '10.0.0.0/24', snat: true }, 'create')).toThrow(/SNAT needs a gateway/)
    expect(() => buildSubnetParams({ cidr: '10.0.0.0/24', dhcpRanges: ['10.0.0.10-10.0.1.20'] }, 'create')).toThrow(/inside 10.0.0.0\/24/)
    expect(() => buildSubnetParams({ cidr: '10.0.0.0/24', dhcpRanges: ['garbage'] }, 'create')).toThrow(/DHCP range/)
    expect(() => buildSubnetParams({ cidr: '10.0.0.0/24', dnszoneprefix: 'bad_name..' }, 'create')).toThrow(/DNS zone prefix/)
  })

  it('takes the CIDR of the existing subnet on update and clears what is empty', () => {
    const p = buildSubnetParams({ cidr: '192.168.0.0/16', gateway: '10.0.0.1' }, 'update', '10.0.0.0/24')
    expect(entries(p)).toEqual([['gateway', '10.0.0.1'], ['delete', 'snat,dhcp-range,dnszoneprefix']])
    expect(() => buildSubnetParams({}, 'update', undefined)).toThrow(/CIDR/)
  })
})

describe('readDhcpRanges', () => {
  it('reads the string form PVE returns and the object form', () => {
    expect(readDhcpRanges([
      'end-address=10.149.1.150,start-address=10.149.1.100',
      { 'start-address': '10.0.0.1', 'end-address': '10.0.0.9' },
      'junk',
      null,
    ])).toEqual([
      { start: '10.149.1.100', end: '10.149.1.150' },
      { start: '10.0.0.1', end: '10.0.0.9' },
    ])
    expect(readDhcpRanges(undefined)).toEqual([])
  })
})
