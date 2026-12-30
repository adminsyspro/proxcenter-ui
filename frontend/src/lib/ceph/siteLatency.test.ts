import { describe, expect, it } from 'vitest'

import { poolDefaultsOf } from './poolDefaults'
import { addressBesideMonitors, latencyTimeoutMs, monitorAddresses, parseSiteLatency, siteLatencyCommand } from './siteLatency'

const SUMMARY = (peer: string, loss: string, rtt = '') => `peer ${peer}\nPING ${peer} (${peer}) 56(84) bytes of data.\n\n--- ${peer} ping statistics ---\n10 packets transmitted, 10 received, ${loss}% packet loss, time 1841ms\n${rtt}\n`

describe('site latency', () => {
  it('quotes every address', () => {
    expect(siteLatencyCommand(['10.0.0.1', "x'; id"])).toBe(
      String.raw`for p in '10.0.0.1' 'x'\''; id'; do echo "peer $p"; LC_ALL=C ping -n -q -c 10 -i 0.2 -W 1 "$p" 2>/dev/null; done; true`,
    )
  })

  it('reads the average, the maximum and the loss of each peer', () => {
    const out = SUMMARY('10.0.0.1', '0', 'rtt min/avg/max/mdev = 0.201/0.312/0.945/0.101 ms') + SUMMARY('10.0.0.2', '30', 'rtt min/avg/max/mdev = 6.1/7.2/9.3/0.4 ms, pipe 2') + SUMMARY('10.0.0.3', '100') + 'peer fd00::1\n'

    expect([...parseSiteLatency(out, ['10.0.0.1', '10.0.0.2', '10.0.0.3', 'fd00::1'])]).toEqual([
      ['10.0.0.1', { avgMs: 0.312, maxMs: 0.945, lossPct: 0 }],
      ['10.0.0.2', { avgMs: 7.2, maxMs: 9.3, lossPct: 30 }],
      ['10.0.0.3', { avgMs: null, maxMs: null, lossPct: 100 }],
      // No route at all: ping prints no summary.
      ['fd00::1', { avgMs: null, maxMs: null, lossPct: 100 }],
    ])
  })

  it('is not slowed down by a node that prints digits without end', () => {
    expect(parseSiteLatency(`peer 10.0.0.1\n${'1'.repeat(300_000)}`, ['10.0.0.1']).get('10.0.0.1')).toEqual({ avgMs: null, maxMs: null, lossPct: 100 })
  })

  it('ignores a peer it did not ask for', () => {
    expect(parseSiteLatency(SUMMARY('10.9.9.9', '0'), ['10.0.0.1']).size).toBe(0)
  })

  it('leaves time for silent peers', () => {
    expect(latencyTimeoutMs(3)).toBe(25_000)
  })

  it('reads the address of the monitors in every form PVE writes', () => {
    expect([...monitorAddresses([
      { name: 'a', host: 'n1', addr: '10.0.0.1:6789/0' }, { name: 'b', host: 'n2', addr: 'v2:10.0.0.2:3300/0' },
      { name: 'n3', addr: '[fd00::3]:6789/0' }, { name: 'n4', addr: '' }, { name: 'n5' },
    ])]).toEqual([['n1', '10.0.0.1'], ['n2', '10.0.0.2'], ['n3', 'fd00::3']])
    expect(monitorAddresses(null).size).toBe(0)
  })

  it('finds the address of a node on a network that holds a monitor, and none elsewhere', () => {
    const ifaces = [{ iface: 'vmbr0', cidr: '192.168.1.5/24' }, { iface: 'bond1', cidr: '10.0.0.5/24' }]

    expect(addressBesideMonitors(ifaces, ['10.0.0.1'])).toBe('10.0.0.5')
    expect(addressBesideMonitors(ifaces, ['10.0.7.1'])).toBeNull()
    expect(addressBesideMonitors(ifaces, ['fd00::3'])).toBeNull()
    expect(addressBesideMonitors(null, ['10.0.0.1'])).toBeNull()
  })
})

describe('poolDefaultsOf', () => {
  it.each([
    [{}, { size: 3, minSize: 2 }],
    [{ global: { 'osd-pool-default-size': '3', 'osd-pool-default-min-size': '2' } }, { size: 3, minSize: 2 }],
    [{ global: { 'osd-pool-default-size': '4' } }, { size: 4, minSize: 2 }],
    [{ global: { 'osd-pool-default-size': 2, 'osd-pool-default-min-size': 3 } }, { size: 2, minSize: 2 }],
    [{ global: { 'osd-pool-default-size': '3' }, mon: { 'osd-pool-default-size': '2' } }, { size: 2, minSize: 1 }],
    [{ global: { 'osd-pool-default-size': 'x' } }, null],
    [null, null],
  ])('%j -> %j', (answer, expected) => {
    expect(poolDefaultsOf(answer)).toEqual(expected)
  })
})
