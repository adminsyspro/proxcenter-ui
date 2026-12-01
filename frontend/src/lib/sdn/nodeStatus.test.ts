import { describe, expect, it } from 'vitest'

import { applyPercent, applyProgress, nodesOutOfDate, reloadsLaunched, sdnNodeStatuses, startApplyTracker } from './nodeStatus'

// Shapes captured on the lab, PVE 9.3.1 (network) and PVE 8 (sdn).
const PVE9 = [
  { id: 'network/pve1-dr/zone/localnetwork', network: 'localnetwork', 'network-type': 'zone', node: 'pve1-dr', status: 'ok', type: 'network' },
  { id: 'network/pve1-dr/zone/tzvl1', network: 'tzvl1', 'network-type': 'zone', node: 'pve1-dr', status: 'pending', type: 'network', 'zone-type': 'vlan' },
  { id: 'network/pve1-dr/zone/acmedr', network: 'acmedr', 'network-type': 'zone', node: 'pve1-dr', status: 'pending', type: 'network', 'zone-type': 'vxlan' },
  { id: 'network/pve2-dr/zone/tzvl1', network: 'tzvl1', 'network-type': 'zone', node: 'pve2-dr', status: 'available', type: 'network', 'zone-type': 'vlan' },
  { id: 'network/pve2-dr/zone/acmedr', network: 'acmedr', 'network-type': 'zone', node: 'pve2-dr', status: 'available', type: 'network', 'zone-type': 'vxlan' },
  { id: 'network/pve3-dr/zone/acmedr', network: 'acmedr', 'network-type': 'zone', node: 'pve3-dr', status: 'error', type: 'network', 'zone-type': 'vxlan' },
  { id: 'network/pve3-dr/zone/tzvl1', network: 'tzvl1', 'network-type': 'zone', node: 'pve3-dr', status: 'pending', type: 'network', 'zone-type': 'vlan' },
  { id: 'qemu/100', type: 'qemu', node: 'pve1-dr', status: 'running' },
  { id: 'node/pve1-dr', type: 'node', node: 'pve1-dr', status: 'online' },
]

describe('sdnNodeStatuses', () => {
  it('reads the PVE 9 network entries and ranks each node by its worst zone', () => {
    const nodes = sdnNodeStatuses(PVE9)
    expect(nodes.map(n => [n.node, n.status])).toEqual([
      ['pve1-dr', 'pending'],
      ['pve2-dr', 'ok'],
      ['pve3-dr', 'error'],
    ])
    expect(nodes[0].zones).toEqual([
      { zone: 'acmedr', status: 'pending' },
      { zone: 'tzvl1', status: 'pending' },
    ])
  })

  it('ignores the localnetwork pseudo zone, guests and nodes', () => {
    const nodes = sdnNodeStatuses(PVE9)
    expect(nodes.flatMap(n => n.zones.map(z => z.zone))).not.toContain('localnetwork')
    expect(nodes).toHaveLength(3)
  })

  it('reads the PVE 8 sdn entries', () => {
    const nodes = sdnNodeStatuses([
      { id: 'sdn/pve1/zvx', type: 'sdn', sdn: 'zvx', node: 'pve1', status: 'available' },
      { id: 'sdn/pve2/zvx', type: 'sdn', sdn: 'zvx', node: 'pve2', status: 'pending' },
    ])
    expect(nodes).toEqual([
      { node: 'pve1', status: 'ok', zones: [{ zone: 'zvx', status: 'available' }] },
      { node: 'pve2', status: 'pending', zones: [{ zone: 'zvx', status: 'pending' }] },
    ])
  })

  it('keeps only the zones the caller may see, and drops a node left empty', () => {
    const nodes = sdnNodeStatuses(PVE9, z => z === 'tzvl1')
    expect(nodes.map(n => n.node)).toEqual(['pve1-dr', 'pve2-dr', 'pve3-dr'])
    expect(nodes.find(n => n.node === 'pve3-dr')?.status).toBe('pending')
    expect(sdnNodeStatuses(PVE9, z => z === 'nothing')).toEqual([])
  })

  it('tolerates a missing status and junk input', () => {
    expect(sdnNodeStatuses(null)).toEqual([])
    expect(sdnNodeStatuses([null, { type: 'network', 'network-type': 'zone', network: 'z1' }])).toEqual([])
    const nodes = sdnNodeStatuses([{ type: 'network', 'network-type': 'zone', network: 'z1', node: 'n1' }])
    expect(nodes).toEqual([{ node: 'n1', status: 'ok', zones: [{ zone: 'z1', status: 'unknown' }] }])
  })
})

describe('nodesOutOfDate', () => {
  it('splits the pending nodes from the nodes in error', () => {
    expect(nodesOutOfDate(sdnNodeStatuses(PVE9))).toEqual({ pending: ['pve1-dr'], error: ['pve3-dr'] })
  })
})

describe('reloadsLaunched', () => {
  it('reads the nodes from the reloadnetworkall log, in order', () => {
    expect(reloadsLaunched([
      { n: 1, t: 'pve3-dr: reloading network config' },
      { n: 2, t: 'info: executing /usr/bin/dpkg -l ifupdown2' },
      { n: 3, t: 'pve2-dr: reloading network config' },
      { n: 4, t: 'pve2-dr: reloading network config' },
      { n: 5, t: 'TASK OK' },
      { n: 6, t: 42 },
    ])).toEqual(['pve3-dr', 'pve2-dr'])
    expect(reloadsLaunched(undefined)).toEqual([])
  })
})

describe('applyProgress', () => {
  const node = (name: string, status: 'ok' | 'pending' | 'error') => ({ node: name, status, zones: [] })

  it('follows the launches while the task runs, then the confirmations', () => {
    const tracker = startApplyTracker([node('pve1', 'pending'), node('pve2', 'ok')])

    const start = applyProgress(tracker, [node('pve1', 'pending'), node('pve2', 'ok')], [], false, false)
    expect(start).toEqual({ total: 2, launched: 0, current: null, confirmed: 0, waiting: ['pve1', 'pve2'] })
    expect(applyPercent(start)).toBe(0)

    const running = applyProgress(tracker, [node('pve1', 'pending'), node('pve2', 'ok')], ['pve2'], false, false)
    expect(running).toMatchObject({ launched: 1, current: 'pve2', confirmed: 0 })
    expect(applyPercent(running)).toBe(25)

    // Task over: pve1 was behind and is now up to date; pve2 still shows its
    // pre-apply state, not trusted before one publishing cycle.
    const ended = applyProgress(tracker, [node('pve1', 'ok'), node('pve2', 'ok')], ['pve2', 'pve1'], true, false)
    expect(ended).toEqual({ total: 2, launched: 2, current: null, confirmed: 1, waiting: ['pve2'] })
    expect(applyPercent(ended)).toBe(75)

    const settled = applyProgress(tracker, [node('pve1', 'ok'), node('pve2', 'ok')], ['pve2', 'pve1'], true, true)
    expect(settled.confirmed).toBe(2)
    expect(applyPercent(settled)).toBe(100)
  })

  it('confirms a node seen pending during the apply without waiting for the cycle', () => {
    const tracker = startApplyTracker([node('pve1', 'ok')])
    applyProgress(tracker, [node('pve1', 'pending')], ['pve1'], false, false)
    expect(applyProgress(tracker, [node('pve1', 'ok')], ['pve1'], true, false).confirmed).toBe(1)
  })

  it('never confirms a node in error', () => {
    const tracker = startApplyTracker([node('pve1', 'ok')])
    const p = applyProgress(tracker, [node('pve1', 'error')], ['pve1'], true, true)
    expect(p).toMatchObject({ confirmed: 0, waiting: ['pve1'] })
    expect(applyPercent({ total: 0, launched: 0, current: null, confirmed: 0, waiting: [] })).toBe(0)
  })
})
