import { describe, expect, it } from 'vitest'

import { clusterNetworks, networkAt } from './serverNetworks'

const cfg = (pub?: string, cluster?: string) => ({ global: { ...(pub && { 'public-network': pub }), ...(cluster && { 'cluster-network': cluster }) } })
const eth = (iface: string, cidr?: string, over = {}) => ({ iface, type: 'eth', active: 1, ...(cidr && { cidr }), ...over })

describe('networkAt', () => {
  it.each([
    ['10.0.0.7', 24, '10.0.0.0/24'],
    ['172.16.77.9', 20, '172.16.64.0/20'],
    ['10.0.0.7', 32, '10.0.0.7/32'],
    ['10.0.0.7', 0, '0.0.0.0/0'],
    ['fd00:0:0:1::7', 64, 'fd00:0:0:1::/64'],
    ['fe80::1:2:3:4', 10, 'fe80::/10'],
    ['1:2:3:4:5:6:7:8', 128, '1:2:3:4:5:6:7:8/128'],
  ])('%s/%i is in %s', (ip, prefix, network) => {
    expect(networkAt(ip, prefix)).toBe(network)
  })

  it.each([['pve1.lan', 24], ['10.0.0', 24], ['10.0.0.256', 24], ['10.0.0.1', 33], ['10.0.0.1', NaN], ['1::2::3', 64], ['1:2:3', 64], ['1:2:3:4:5:6:7::8', 64], ['fd00::xyz', 64], ['', 0]])('says nothing of %s/%i', (ip, prefix) => {
    expect(networkAt(ip, prefix)).toBeNull()
  })
})

describe('clusterNetworks', () => {
  it('keeps apart three networks and gives the address of each node on each', () => {
    const got = clusterNetworks(cfg('10.1.0.0/24', '10.2.0.0/24'), [{ node: 'a', ring0_addr: '10.3.0.1' }], {
      a: [eth('eno1', '10.1.0.1/24'), eth('eno2', '10.2.0.1/24'), eth('eno3', '10.3.0.1/24'), eth('eno4', '192.168.0.1/24'), eth('lo', '127.0.0.1/8')],
    })

    expect(got.nets).toEqual([
      { id: 'public', uses: ['public'], cidrs: ['10.1.0.0/24'] },
      { id: 'cluster', uses: ['cluster'], cidrs: ['10.2.0.0/24'] },
      { id: 'corosync0', uses: ['corosync0'], cidrs: ['10.3.0.0/24'] },
    ])
    expect(got.nodes.a?.map(x => [x.net, x.address, x.iface])).toEqual([
      ['public', '10.1.0.1', 'eno1'], ['cluster', '10.2.0.1', 'eno2'], ['corosync0', '10.3.0.1', 'eno3'], [null, '192.168.0.1', 'eno4'],
    ])
    expect(got.unread).toEqual([])
  })

  it('draws one network for everything that shares it, and uses the public one when no cluster network is set', () => {
    const got = clusterNetworks(cfg('10.1.0.5/24'), [{ name: 'a', ring0_addr: '10.1.0.1', ring1_addr: '10.9.0.1' }], { a: [eth('eno1', '10.1.0.1/24'), eth('eno2', '10.9.0.1/24')] })

    expect(got.nets).toEqual([
      { id: 'public', uses: ['public', 'cluster', 'corosync0'], cidrs: ['10.1.0.0/24'] },
      { id: 'corosync1', uses: ['corosync1'], cidrs: ['10.9.0.0/24'] },
    ])
  })

  it('keeps the same networks when a node stops, and says nothing of its addresses', () => {
    const members = [{ node: 'a', ring0_addr: '10.1.0.1' }, { node: 'b', ring0_addr: '10.1.1.1' }]
    const got = clusterNetworks(cfg('10.1.0.0/24, 10.1.1.0/24'), members, { a: [eth('eno1', '10.1.0.1/24')], b: null })

    expect(got.nets).toEqual([{ id: 'public', uses: ['public', 'cluster', 'corosync0'], cidrs: ['10.1.0.0/24', '10.1.1.0/24'] }])
    expect(got.nodes.b).toBeNull()
  })

  it('has no port for a node that is not on a network', () => {
    const got = clusterNetworks(cfg('10.1.0.0/24', '10.2.0.0/24'), [], { witness: [eth('eno1', '10.1.0.9/24')] })

    expect(got.nodes.witness?.map(a => a.net)).toEqual(['public'])
  })

  it('names what an interface stands on, down to the cards', () => {
    const got = clusterNetworks(cfg('10.1.0.0/24', '10.2.0.0/24'), [], {
      a: [
        { iface: 'vmbr0', type: 'bridge', bridge_ports: 'bond0', cidr: '10.1.0.1/24', active: 1 },
        { iface: 'bond0', type: 'bond', slaves: 'eno1 eno2', active: 1 }, eth('eno1'), eth('eno2'),
        { iface: 'bond0.20', type: 'vlan', cidr: '10.2.0.1/24', active: 1 },
        { iface: 'vmbr9', type: 'bridge', bridge_ports: 'none', cidr6: 'fd00::1/64', active: 1 },
      ],
    })

    expect(got.nodes.a?.map(x => x.iface)).toEqual(['vmbr0 › bond0 (eno1 + eno2)', 'bond0.20 › bond0 (eno1 + eno2)', 'vmbr9'])
  })

  it('says nothing of the state of a card: what PVE sends is out of date', () => {
    const read = (active: number | undefined) => clusterNetworks(cfg('10.1.0.0/24'), [], { a: [eth('eno1', '10.1.0.1/24', { active })] })

    expect(read(undefined)).toEqual(read(1))
  })

  it('does not loop on interfaces that name each other', () => {
    const got = clusterNetworks(cfg('10.1.0.0/24'), [], { a: [eth('x', '10.1.0.1/24', { slaves: 'y' }), eth('y', undefined, { slaves: 'x' })] })

    expect(got.nodes.a?.[0].iface).toMatch(/^x › y/)
  })

  it('shows a Corosync host name as it is configured, without an interface', () => {
    const got = clusterNetworks(cfg('10.1.0.0/24'), [{ node: 'a', ring0_addr: 'a.lan' }], { a: [eth('eno1', '10.1.0.1/24')] })

    expect(got.nets[1]).toEqual({ id: 'corosync0', uses: ['corosync0'], cidrs: [] })
    expect(got.nodes.a?.[1]).toEqual({ net: 'corosync0', address: 'a.lan', iface: null })
  })

  it('says what it could not read, and never guesses it', () => {
    expect(clusterNetworks(null, null, { a: null })).toEqual({ nets: [], nodes: { a: null }, unread: ['ceph', 'corosync'] })
    expect(clusterNetworks({}, [], {}).unread).toEqual(['ceph'])
  })
})
