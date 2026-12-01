import { describe, expect, it } from 'vitest'

import { pveErrorText, SdnInputError } from './errors'
import { buildZoneParams, isEditableZoneType, parseZoneId } from './zones'

const params = (p: URLSearchParams) => Object.fromEntries(p.entries())

describe('parseZoneId', () => {
  it('accepts 2 to 8 lowercase letters or digits starting with a letter', () => {
    expect(parseZoneId('zl')).toBe('zl')
    expect(parseZoneId(' prodvx1 ')).toBe('prodvx1')
    expect(parseZoneId('abcdefgh')).toBe('abcdefgh')
  })

  it.each(['', 'a', '1zone', 'Zone', 'abcdefghi', 'zo-ne', null, 42])('refuses %p', (v) => {
    expect(() => parseZoneId(v)).toThrow(SdnInputError)
  })
})

describe('buildZoneParams on create', () => {
  it('builds a Simple zone with DHCP on the pve IPAM', () => {
    expect(params(buildZoneParams({ zone: 'zsimple', type: 'simple', ipam: 'pve', dhcp: true, mtu: '1500' }, 'create'))).toEqual({
      zone: 'zsimple', type: 'simple', ipam: 'pve', dhcp: 'dnsmasq', mtu: '1500',
    })
  })

  it('refuses DHCP without IPAM, and DHCP outside a Simple zone', () => {
    expect(() => buildZoneParams({ zone: 'zs', type: 'simple', dhcp: true }, 'create')).toThrow(/needs an IPAM/)
    expect(() => buildZoneParams({ zone: 'zv', type: 'vlan', bridge: 'vmbr0', dhcp: true, ipam: 'pve' }, 'create')).toThrow(/only available on a Simple zone/)
  })

  it('builds a VLAN zone restricted to some nodes', () => {
    expect(params(buildZoneParams({ zone: 'zvlan', type: 'vlan', bridge: 'vmbr1', nodes: ['pve1', 'pve2', 'pve1'] }, 'create'))).toEqual({
      zone: 'zvlan', type: 'vlan', bridge: 'vmbr1', nodes: 'pve1,pve2',
    })
  })

  it('requires the bridge of a VLAN zone', () => {
    expect(() => buildZoneParams({ zone: 'zvlan', type: 'vlan' }, 'create')).toThrow(/Bridge/)
    expect(() => buildZoneParams({ zone: 'zvlan', type: 'vlan', bridge: 'vmbr0; rm' }, 'create')).toThrow(/Bridge/)
  })

  it('builds a VXLAN zone from a peer list in any separator', () => {
    expect(params(buildZoneParams({ zone: 'zvx', type: 'vxlan', peers: '10.0.0.1, 10.0.0.2;10.0.0.3\n10.0.0.1' }, 'create'))).toEqual({
      zone: 'zvx', type: 'vxlan', peers: '10.0.0.1,10.0.0.2,10.0.0.3',
    })
  })

  it('requires valid VXLAN peers', () => {
    expect(() => buildZoneParams({ zone: 'zvx', type: 'vxlan', peers: '' }, 'create')).toThrow(/at least one/)
    expect(() => buildZoneParams({ zone: 'zvx', type: 'vxlan', peers: 'pve1' }, 'create')).toThrow(/not an IP/)
  })

  it('refuses EVPN, QinQ and unknown types', () => {
    expect(() => buildZoneParams({ zone: 'zev', type: 'evpn' }, 'create')).toThrow(/EVPN zones are declared/)
    expect(() => buildZoneParams({ zone: 'zq', type: 'qinq' }, 'create')).toThrow(SdnInputError)
  })

  it('validates MTU, nodes and IPAM', () => {
    expect(() => buildZoneParams({ zone: 'zs', type: 'simple', mtu: 1000 }, 'create')).toThrow(/MTU/)
    expect(() => buildZoneParams({ zone: 'zs', type: 'simple', mtu: '1500.5' }, 'create')).toThrow(/MTU/)
    expect(() => buildZoneParams({ zone: 'zs', type: 'simple', nodes: 'pve 1;' }, 'create')).not.toThrow()
    expect(() => buildZoneParams({ zone: 'zs', type: 'simple', nodes: ['pve_1'] }, 'create')).toThrow(/not a node name/)
    expect(() => buildZoneParams({ zone: 'zs', type: 'simple', ipam: 'p v e' }, 'create')).toThrow(/IPAM/)
  })
})

describe('buildZoneParams on update', () => {
  it('uses the type of the existing zone and clears the fields sent empty', () => {
    expect(params(buildZoneParams({ type: 'vxlan', nodes: [], mtu: '', ipam: '', bridge: 'vmbr2' }, 'update', 'vlan'))).toEqual({
      bridge: 'vmbr2', delete: 'nodes,mtu,ipam',
    })
  })

  it('clears DHCP when it is turned off on a Simple zone', () => {
    expect(params(buildZoneParams({ ipam: 'pve', dhcp: false }, 'update', 'simple'))).toEqual({
      ipam: 'pve', delete: 'nodes,mtu,dhcp',
    })
  })

  it('refuses to edit a type ProxCenter does not manage here', () => {
    expect(() => buildZoneParams({}, 'update', 'evpn')).toThrow(/managed in Proxmox/)
    expect(() => buildZoneParams({}, 'update', undefined)).toThrow(SdnInputError)
  })
})

describe('isEditableZoneType', () => {
  it('knows the three editable types', () => {
    expect(['simple', 'vlan', 'vxlan', 'evpn', 'qinq', 1].map(isEditableZoneType)).toEqual([true, true, true, false, false, false])
  })
})

describe('pveErrorText', () => {
  it('keeps the field errors of a PVE 400', () => {
    const e = new Error('PVE 400 /cluster/sdn/zones: {"errors":{"zone":"zone ID \'zvx\' already defined"},"data":null}')
    expect(pveErrorText(e)).toBe("zone: zone ID 'zvx' already defined")
  })

  it('falls back to the message, then to the plain body', () => {
    expect(pveErrorText(new Error('PVE 500 /cluster/sdn/zones/zvx: {"message":"cannot delete zone zvx, used by vnet v1\\n","data":null}')))
      .toBe('cannot delete zone zvx, used by vnet v1')
    expect(pveErrorText(new Error('PVE 500 /cluster/sdn: plain failure'))).toBe('plain failure')
    expect(pveErrorText(new Error('socket hang up'))).toBe('socket hang up')
    expect(pveErrorText('boom')).toBe('boom')
  })

  it('drops the Perl location Proxmox appends', () => {
    const e = new Error('PVE 500 /cluster/sdn/zones/t1: {"message":"delete sdn zone object failed: zone t1 is used by vnet v1 at /usr/share/perl5/PVE/Network/SDN/Zones/Plugin.pm line 247.\\n"}')
    expect(pveErrorText(e)).toBe('delete sdn zone object failed: zone t1 is used by vnet v1.')
  })
})
