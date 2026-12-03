import { describe, it, expect, afterEach, vi } from 'vitest'

import { buildSeries, groupOnlineNodes, loadNodeRrdSeries, mergeClusterSeries, nodeSeriesKey } from './nodeRrd'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('buildSeries', () => {
  it('reads fractions as percentages and sorts by time', () => {
    expect(buildSeries([
      { time: 20, cpu: 0.5, mem: 0.25, netin: 10, netout: 20, iowait: 0.012 },
      { time: 10, cpu: 0.1, mem: 0.5 },
    ])).toEqual([
      { t: 10, cpu: 10, ram: 50, netin: 0, netout: 0, iowait: 0 },
      { t: 20, cpu: 50, ram: 25, netin: 10, netout: 20, iowait: 1.2 },
    ])
  })

  it('takes percentages above 1.5 as they are and derives RAM from the byte figures', () => {
    expect(buildSeries([{ t: 1, cpu_avg: 250, memused: 2048, memtotal: 4096 }])).toEqual([
      { t: 1, cpu: 100, ram: 50, netin: 0, netout: 0, iowait: 0 },
    ])
  })

  it('reads zero without a figure or a total, and skips undated points', () => {
    expect(buildSeries([{ timestamp: 5, mem: 2048 }, { cpu: 1 }])).toEqual([
      { t: 5, cpu: 0, ram: 0, netin: 0, netout: 0, iowait: 0 },
    ])
    expect(buildSeries(null)).toEqual([])
  })
})

describe('groupOnlineNodes', () => {
  it('groups the online nodes by connection, by node name first', () => {
    expect(groupOnlineNodes([
      { connId: 'c1', node: 'pve1', name: 'n1', status: 'online' },
      { connId: 'c1', name: 'pve2', status: 'online' },
      { connId: 'c2', name: 'pve3', status: 'offline' },
    ])).toEqual({ c1: ['pve1', 'pve2'] })
  })

  it('keys a node by its connection and name', () => {
    expect(nodeSeriesKey({ connId: 'c1', node: 'pve1', name: 'x' })).toBe('c1:pve1')
    expect(nodeSeriesKey({ connId: 'c1', name: 'x' })).toBe('c1:x')
  })
})

describe('loadNodeRrdSeries', () => {
  const reply = (body: unknown, ok = true) => Promise.resolve(new Response(JSON.stringify(body), { status: ok ? 200 : 500 }))

  it('fetches every node and keeps the non-empty series', async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('pve1')) return reply({ data: [{ time: 1, cpu: 0.2 }] })
      if (url.includes('pve2')) return reply({ data: { a: { time: 2, cpu: 0.4 } } })
      if (url.includes('pve3')) return reply([{ time: 3, cpu: 0.6 }])
      if (url.includes('pve4')) return reply({ data: [] })
      if (url.includes('pve5')) return reply({}, false)

      return Promise.reject(new Error('down'))
    })

    vi.stubGlobal('fetch', fetchMock)

    const map = await loadNodeRrdSeries({ c1: ['pve1', 'pve2', 'pve3'], c2: ['pve4', 'pve5', 'pve6'] }, 'hour', new AbortController().signal)

    expect(Object.keys(map)).toEqual(['c1:pve1', 'c1:pve2', 'c1:pve3'])
    expect(map['c1:pve2'][0].cpu).toBe(40)
    expect(fetchMock).toHaveBeenCalledTimes(6)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/connections/c1/rrd?path=%2Fnodes%2Fpve1&timeframe=hour')
  })

  it('reads nothing from an answer of another shape', async () => {
    vi.stubGlobal('fetch', vi.fn(() => reply('text')))

    expect(await loadNodeRrdSeries({ c1: ['pve1'] }, 'hour', new AbortController().signal)).toEqual({})
  })
})

describe('mergeClusterSeries', () => {
  const p = (t: number, cpu: number, netin = 0) => ({ t, cpu, ram: cpu, netin, netout: 0, iowait: 0 })

  it('averages the load and sums the network along the longest series', () => {
    const merged = mergeClusterSeries(['a', 'b', 'missing'], { a: [p(1, 10, 5), p(2, 20, 5)], b: [p(1, 30, 1)] })

    expect(merged).toEqual([
      { t: 1, cpu: 20, ram: 20, netin: 6, netout: 0, iowait: 0 },
      { t: 2, cpu: 20, ram: 20, netin: 5, netout: 0, iowait: 0 },
    ])
  })

  it('is empty without any series', () => {
    expect(mergeClusterSeries(['a'], {})).toEqual([])
  })
})
