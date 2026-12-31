import { describe, expect, it } from 'vitest'

import { lanesOf, serverFrames, serverLinks, type ServerLinks } from './serverMap'
import type { CephNetworks } from './serverNetworks'
import type { Site, SiteLayout } from './siteTolerance'
import type { CephInventory } from './types'

const site = (name: string, hosts: string[]): Site => ({ name, hosts, osdIds: [], osdUp: 1, lost: false, nodes: hosts.length, nodesUp: hosts.length })
const layoutOf = (sites: Site[], tiebreaker: string | null = null): SiteLayout => ({ type: 'datacenter', stretch: tiebreaker !== null, tiebreaker, sites })
const inventory = (osdHosts: string[], pveNodes = osdHosts, mons: object[] = []) => ({
  pveNodes,
  pveNodeStatus: Object.fromEntries(pveNodes.map(n => [n, 'online'])),
  osds: { list: osdHosts.map((host, id) => ({ id, host, up: true, in: true, usedPct: 10 })) },
  monitors: { list: mons },
  managers: { active: null, standbys: [] },
  mds: { list: [] },
}) as unknown as CephInventory
const names = (frames: ReturnType<typeof serverFrames>) => frames.map(f => [f.site?.name ?? null, f.outside, f.columns.map(c => c.map(h => h.name))])

describe('serverFrames', () => {
  it('puts each server under its site, and the rest apart', () => {
    const inv = inventory(['a1', 'a2', 'b1'], ['a1', 'a2', 'b1', 'witness'], [{ name: 'witness', host: 'witness', crushLocation: { datacenter: 'c' } }])

    expect(names(serverFrames(inv, layoutOf([site('a', ['a1', 'a2']), site('b', ['b1'])], 'witness')))).toEqual([
      ['a', false, [['a1', 'a2']]], ['b', false, [['b1']]], [null, true, [['witness']]],
    ])
  })

  it('spreads a cluster without sites over three columns, servers without OSD included', () => {
    expect(names(serverFrames(inventory(['n1', 'n2', 'n3', 'n4'], ['n1', 'n2', 'n3', 'n4', 'n5']), null))).toEqual([[null, false, [['n1', 'n2'], ['n3', 'n4'], ['n5']]]])
    expect(names(serverFrames(inventory(['n1']), null))).toEqual([[null, false, [['n1']]]])
    expect(serverFrames(inventory([]), null)).toEqual([])
  })

  it('does not list twice a node whose CRUSH host has another form of its name', () => {
    expect(names(serverFrames(inventory(['n1.lan'], ['n1']), null))).toEqual([[null, false, [['n1.lan']]]])
  })
})

const networks: CephNetworks = {
  nets: [{ id: 'public', uses: ['public'], cidrs: [] }, { id: 'cluster', uses: ['cluster'], cidrs: [] }],
  nodes: { a: [{ net: 'public', address: '10.0.0.1', iface: 'eno1' }, { net: 'cluster', address: '10.1.0.1', iface: 'eno2' }], b: null, w: [{ net: 'public', address: '10.0.0.9', iface: 'eno1' }] },
  unread: [],
}

describe('serverLinks', () => {
  const inv = { pveNodes: ['a', 'b', 'w', 'off'], pveNodeStatus: { a: 'online', b: 'online', w: 'online', off: 'offline' } }
  const ports = (host: string) => serverLinks(host, inv, networks).ports

  it('tells a network the server is not on, and one nobody could read', () => {
    expect([ports('a'), ports('w'), ports('b')]).toEqual([['on', 'on'], ['on', 'none'], ['none', 'none']])
  })

  it('cuts every port of a server that is off, and shows no address', () => {
    expect(serverLinks('off', inv, networks)).toEqual({ off: true, addresses: null, ports: ['cut', 'cut'] })
  })

  it('has no port without the networks', () => {
    expect(serverLinks('a', inv, null)).toEqual({ off: false, addresses: null, ports: [] })
  })
})

describe('lanesOf', () => {
  it('goes down to the last server on the network, and is live as soon as one is', () => {
    const server = (...ports: ServerLinks['ports']): ServerLinks => ({ off: false, addresses: [], ports })

    expect(lanesOf([server('on', 'cut', 'none'), server('none', 'cut', 'none')], 3)).toEqual([{ last: 0, live: true }, { last: 1, live: false }, { last: -1, live: false }])
  })
})
