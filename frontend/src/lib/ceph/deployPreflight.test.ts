import { describe, expect, it } from 'vitest'

import { cephNodeState, defaultNetwork, defaultRepository, installStatus, nodeNetworks, publicNetworkOf, readReleases } from './deployPreflight'

/*
   ui#1450: what the deploy wizard reads of each node. The messages are PVE's
   own (PVE/Ceph/Tools.pm, PVE 9.2.26): "binary not installed: ..." without
   the packages, "pveceph configuration not initialized - ..." before init.
*/

describe('cephNodeState', () => {
  it('reads the state of Ceph on a node from its status read', () => {
    expect(cephNodeState({ ok: true })).toBe('initialized')
    expect(cephNodeState({ error: { message: 'binary not installed: /usr/bin/ceph-mon\n', statusCode: 500 } })).toBe('absent')
    expect(cephNodeState({ error: { statusCode: 501, message: 'Not implemented' } })).toBe('absent')
    expect(cephNodeState({ error: { message: "pveceph configuration not initialized - missing '/etc/pve/ceph.conf'" } })).toBe('installed')
    expect(cephNodeState({ error: { message: 'rados_connect failed - timeout' } })).toBe('unknown')
  })
})

describe('installStatus', () => {
  it('reads the install log of the SSH account', () => {
    expect(installStatus(null)).toBe('UNKNOWN')
    expect(installStatus('update available package list\nunpacking ceph-mon')).toBe('RUNNING')
    expect(installStatus('installed ceph tentacle successfully!\nPXC_EXIT:0')).toBe('COMPLETED')
    expect(installStatus('E: Failed to fetch https://enterprise.proxmox.com/... 401 Unauthorized\nPXC_EXIT:100')).toBe('FAILED')
  })
})

describe('wizard defaults', () => {
  it('proposes the /24 of the node address as the public network', () => {
    expect(publicNetworkOf('10.42.0.101')).toBe('10.42.0.0/24')
    expect(publicNetworkOf('fd00::5')).toBe('')
    expect(publicNetworkOf(null)).toBe('')
  })

  it('takes the enterprise repository on a node with an active subscription only', () => {
    expect(defaultRepository({ status: 'active' })).toBe('enterprise')
    expect(defaultRepository({ status: 'notfound' })).toBe('no-subscription')
    expect(defaultRepository(null)).toBe('no-subscription')
  })

  it('keeps the releases PVE offers that ProxCenter installs', () => {
    const releases = [
      { release: 'reef', available: 0, 'is-default': 0 },
      { release: 'squid', available: 1, 'is-default': 0 },
      { release: 'tentacle', available: 1, 'is-default': 1 },
      { release: 'umbrella', available: 1, 'is-default': 0, unsupported: 1 },
    ]
    expect(readReleases(releases)).toEqual(['tentacle', 'squid'])
    expect(readReleases(null)).toEqual(['tentacle', 'squid'])
  })
})

describe('nodeNetworks', () => {
  // GET /nodes/pxc1450-1/network on the lab (PVE 9.3.1): the bridge holds the address, the NIC under it none.
  const LAB = [
    { iface: 'vmbr0', type: 'bridge', cidr: '10.42.0.151/24', address: '10.42.0.151', active: 1 },
    { iface: 'ens18', type: 'eth', active: 1 },
  ]

  it('lists the IPv4 networks of the node, as Proxmox offers them for Ceph', () => {
    expect(nodeNetworks(LAB)).toEqual([{ network: '10.42.0.0/24', iface: 'vmbr0', type: 'bridge', address: '10.42.0.151' }])
  })

  it('keeps one entry per network, sorted, and skips what is not an IPv4 network', () => {
    const more = [
      ...LAB,
      { iface: 'vmbr1', type: 'bridge', cidr: '10.10.10.5/24', address: '10.10.10.5' },
      { iface: 'bond0', type: 'bond', cidr: '10.10.10.6/24', address: '10.10.10.6' },
      { iface: 'vmbr2', type: 'bridge', cidr: '172.16.8.1/22', address: '172.16.8.1' },
      { iface: 'vmbr3', type: 'bridge', cidr6: 'fd00::5/64' },
      { iface: 'bad', type: 'bridge', cidr: '300.1.1.1/24' },
    ]
    expect(nodeNetworks(more).map(n => `${n.network} ${n.iface}`)).toEqual(['10.10.10.0/24 vmbr1', '10.42.0.0/24 vmbr0', '172.16.8.0/22 vmbr2'])
    expect(nodeNetworks(null)).toEqual([])
  })

  it('proposes the network holding the node address, else the first one, else a /24 of the address', () => {
    const nets = nodeNetworks([{ iface: 'vmbr1', cidr: '10.10.10.5/24' }, ...LAB])
    expect(defaultNetwork(nets, '10.42.0.151')).toBe('10.42.0.0/24')
    expect(defaultNetwork(nets, '192.168.1.4')).toBe('10.10.10.0/24')
    expect(defaultNetwork([], '192.168.1.4')).toBe('192.168.1.0/24')
  })
})

