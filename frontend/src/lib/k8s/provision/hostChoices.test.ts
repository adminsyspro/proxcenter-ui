import { describe, expect, it } from 'vitest'

import { cidrNetwork, combineHostChoices, hostFits, pickBridge, type HostReading } from './hostChoices'

const local = { storage: 'local', type: 'dir', content: 'iso,import,snippets,vztmpl' }
const zfs = { storage: 'local-zfs', type: 'zfspool', content: 'images,rootdir' }
const nfs = { storage: 'nfs', type: 'nfs', content: 'images,import', shared: 1 }

function reading(storages: HostReading['storages'], bridges: string[]): HostReading {
  return { storages, choices: bridges.map(name => ({ name, type: 'bridge' })) }
}

describe('combineHostChoices', () => {
  it('offers only what every chosen host has', () => {
    const c = combineHostChoices([
      reading([local, zfs, nfs], ['vmbr0', 'vmbr1']),
      reading([local, nfs], ['vmbr0']),
    ])
    expect(c.imageDatastores.map(s => s.storage)).toEqual(['local', 'nfs'])
    expect(c.vmDatastores.map(s => s.storage)).toEqual(['nfs'])
    expect(c.snippetDatastores.map(s => s.storage)).toEqual(['local'])
    expect(c.bridges.map(b => b.iface)).toEqual(['vmbr0'])
  })

  it('keeps the shared flag and the VNet kind of the first host', () => {
    const c = combineHostChoices([{ storages: [nfs], choices: [{ name: 'tenant1', kind: 'vnet', displayName: 'Tenant 1' }] }])
    expect(c.imageDatastores[0].shared).toBe(1)
    expect(c.bridges).toEqual([{ iface: 'tenant1', type: 'vnet', displayName: 'Tenant 1', isolated: false }])
  })

  it('describes each bridge by its network, lists the isolated ones last and flags a bridge isolated on any host', () => {
    const c = combineHostChoices([
      { storages: [], choices: [
        { name: 'vmbr1', type: 'OVSBridge', comments: 'internal OVS bridge', isolated: true },
        { name: 'vmbr0', type: 'bridge', cidr: '10.42.0.102/24', comments: 'LAN' },
        { name: 'vmbr2', type: 'bridge', cidr: '192.168.7.1/24' },
      ] },
      { storages: [], choices: [
        { name: 'vmbr0', type: 'bridge', cidr: '10.42.0.103/24' },
        { name: 'vmbr1', type: 'OVSBridge' },
        { name: 'vmbr2', type: 'bridge', isolated: true },
      ] },
    ])
    expect(c.bridges.map(b => b.iface)).toEqual(['vmbr0', 'vmbr1', 'vmbr2'])
    expect(c.bridges[0]).toEqual({ iface: 'vmbr0', type: 'bridge', displayName: null, network: '10.42.0.0/24', comments: 'LAN', isolated: false })
    expect(c.bridges[1]).toEqual({ iface: 'vmbr1', type: 'OVSBridge', displayName: null, comments: 'internal OVS bridge', isolated: true })
    expect(c.bridges[2]).toMatchObject({ iface: 'vmbr2', isolated: true })
  })

  it('leaves out disabled storages and a shared snippet storage', () => {
    const c = combineHostChoices([reading([{ ...local, enabled: 0 }, { ...nfs, content: 'snippets' }], [])])
    expect(c.imageDatastores).toEqual([])
    expect(c.snippetDatastores).toEqual([])
  })

  it('offers nothing without a host', () => {
    expect(combineHostChoices([])).toEqual({ imageDatastores: [], vmDatastores: [], snippetDatastores: [], bridges: [] })
  })
})

describe('cidrNetwork', () => {
  it('gives the network of an IPv4 address, and an IPv6 one as-is', () => {
    expect(cidrNetwork('10.42.0.102/24')).toBe('10.42.0.0/24')
    expect(cidrNetwork('172.16.5.9/20')).toBe('172.16.0.0/20')
    expect(cidrNetwork('10.1.2.3/32')).toBe('10.1.2.3/32')
    expect(cidrNetwork('10.1.2.3/0')).toBe('0.0.0.0/0')
    expect(cidrNetwork('fd00::1/64')).toBe('fd00::1/64')
    expect(cidrNetwork('10.42.0.102')).toBe('10.42.0.102')
    expect(cidrNetwork(undefined)).toBeUndefined()
  })
})

describe('pickBridge', () => {
  const lan = { iface: 'vmbr0', type: 'bridge', isolated: false }
  const internal = { iface: 'vmbr1', type: 'OVSBridge', isolated: true }
  const dmz = { iface: 'vmbr2', type: 'bridge', isolated: false }

  it('keeps the bridge chosen while every host offers it, isolated or not', () => {
    expect(pickBridge('vmbr1', [lan, internal])).toBe('vmbr1')
  })

  it('takes the only bridge that leaves the hosts when the choice is gone', () => {
    expect(pickBridge('', [internal, lan])).toBe('vmbr0')
    expect(pickBridge('vmbr9', [lan, internal])).toBe('vmbr0')
  })

  it('leaves the choice to the operator between several such bridges, or none', () => {
    expect(pickBridge('', [lan, dmz, internal])).toBe('')
    expect(pickBridge('', [internal])).toBe('')
  })
})

describe('hostFits', () => {
  const need = { imageDatastore: 'local', vmDatastore: 'local-zfs', bridge: 'vmbr0', snippetDatastore: 'local' }

  it('accepts a host offering the cluster datastores and bridge', () => {
    expect(hostFits(reading([local, zfs], ['vmbr0']), need)).toBe(true)
  })

  it('refuses a host missing one of them', () => {
    expect(hostFits(reading([local], ['vmbr0']), need)).toBe(false)
    expect(hostFits(reading([local, zfs], ['vmbr1']), need)).toBe(false)
    expect(hostFits(reading([{ ...local, content: 'import' }, zfs], ['vmbr0']), need)).toBe(false)
  })

  it('does not ask a Talos cluster for snippets', () => {
    expect(hostFits(reading([{ ...local, content: 'import' }, zfs], ['vmbr0']), { ...need, snippetDatastore: undefined })).toBe(true)
  })
})
