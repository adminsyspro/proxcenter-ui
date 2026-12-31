import { describe, expect, it } from 'vitest'

import { haMemory, missingMemory } from './siteHaMemory'
import type { CephInventory } from './types'

type Ha = NonNullable<CephInventory['ha']>
/** Nodes are named after their site: a1, a2, b1... */
const siteOf = (node: string) => (/^[abc]\d$/.test(node) ? node[0] : null)
const guest = (id: number, node: string, mem: number, on?: string[]) => ({ id: `vm:${id}`, label: `g${id}`, node, mem, on })
const run = (free: Record<string, number>, guests: Ha['guests'], over: Partial<Ha> = {}, sites = ['a', 'b']) =>
  haMemory({ nodes: Object.entries(free).map(([name, f]) => ({ name, free: f })), guests, together: [], apart: [], unmanaged: 0, ...over }, sites, siteOf)

describe('haMemory', () => {
  it('counts what each site would send to the others', () => {
    const r = run({ a1: 40, b1: 30, c1: 20 }, [guest(1, 'a1', 25), guest(2, 'a1', 10), guest(3, 'b1', 8)], { unmanaged: 4 }, ['a', 'b', 'c'])

    expect(r).toMatchObject({ state: 'ok', worst: null, unmanaged: 4, outside: [] })
    expect(r.losses).toEqual([
      { site: 'a', guests: 2, need: 35, free: 50, unplaced: [], blocked: [] },
      { site: 'b', guests: 1, need: 8, free: 60, unplaced: [], blocked: [] },
      { site: 'c', guests: 0, need: 0, free: 70, unplaced: [], blocked: [] },
    ])
  })

  it('reports the loss that lacks the most memory', () => {
    const r = run({ a1: 20, b1: 10 }, [guest(1, 'a1', 14), guest(2, 'b1', 32)])

    expect(r.state).toBe('fail')
    expect(r.worst).toMatchObject({ site: 'b', unplaced: [{ label: 'g2', mem: 32 }] })
    expect(r.losses.map(missingMemory)).toEqual([4, 12])
  })

  it('does not add up the memory of several nodes for one guest', () => {
    const r = run({ a1: 0, b1: 40, b2: 40 }, [guest(1, 'a1', 64)])

    expect(r.worst).toMatchObject({ site: 'a', unplaced: [{ label: 'g1', mem: 64 }] })
    expect(missingMemory(r.worst!)).toBe(0)
  })

  it('finds a place that filling the fullest node, or the emptiest, would miss', () => {
    // Fullest first: 6 goes to b1 (6), 5 and 5 to b2 (10). Emptiest first: 6 to b2, then one 5 has nowhere to go.
    expect(run({ a1: 0, b1: 6, b2: 10 }, [guest(1, 'a1', 6), guest(2, 'a1', 5), guest(3, 'a1', 5)]).state).toBe('ok')
    // Tied to b1 or b2, the largest must leave b1 to the one that can only go there.
    expect(run({ a1: 0, b1: 6, b2: 10 }, [guest(1, 'a1', 6), guest(2, 'a1', 5, ['b1'])]).state).toBe('ok')
  })

  it('tells a guest blocked by a rule from one that lacks memory', () => {
    expect(run({ a1: 0, b1: 90 }, [guest(1, 'a1', 20, ['a1'])]).worst).toMatchObject({ unplaced: [{ label: 'g1' }], blocked: ['g1'] })
    expect(run({ a1: 0, b1: 10, b2: 90 }, [guest(1, 'a1', 20, ['a1', 'b1'])]).worst).toMatchObject({ unplaced: [{ label: 'g1' }], blocked: [] })
  })

  it('follows the strict node rules', () => {
    expect(run({ a1: 0, b1: 10, b2: 90 }, [guest(1, 'a1', 20, ['a1', 'b1'])]).worst).toMatchObject({ site: 'a' })
    expect(run({ a1: 0, b1: 10, b2: 90 }, [guest(1, 'a1', 20, ['a1', 'b2'])]).state).toBe('ok')
  })

  it('keeps together the guests a rule keeps together, next to those still running', () => {
    const both = [guest(1, 'a1', 30), guest(2, 'a1', 30)]

    expect(run({ a1: 0, b1: 40, b2: 40 }, both).state).toBe('ok')
    expect(run({ a1: 0, b1: 40, b2: 40 }, both, { together: [['vm:1', 'vm:2']] }).worst?.unplaced).toHaveLength(2)
    // vm:3 runs on b1: vm:1 can only join it there.
    expect(run({ a1: 90, b1: 10, b2: 90 }, [guest(1, 'a1', 30), guest(3, 'b1', 5)], { together: [['vm:1', 'vm:3'], ['vm:8', 'vm:9']] }).worst).toMatchObject({ site: 'a' })
  })

  it('keeps apart the guests a rule keeps apart, those still running included', () => {
    const guests = [guest(1, 'a1', 5), guest(2, 'a1', 5)]

    expect(run({ a1: 90, b1: 90 }, guests, { apart: [['vm:1', 'vm:2']] }).worst?.unplaced).toEqual([{ label: 'g2', mem: 5 }])
    expect(run({ a1: 90, b1: 90, b2: 90 }, guests, { apart: [['vm:1', 'vm:2']] }).state).toBe('ok')
    expect(run({ a1: 90, b1: 90 }, [guest(1, 'a1', 5), guest(3, 'b1', 5)], { apart: [['vm:1', 'vm:3']] }).state).toBe('fail')
  })

  it('leaves out the nodes outside the sites, and their memory', () => {
    const r = run({ a1: 40, b1: 10, witness: 500 }, [guest(1, 'a1', 20), guest(2, 'witness', 5)])

    expect(r.outside).toEqual(['witness'])
    expect(r.worst).toMatchObject({ site: 'a', free: 10 })
    expect(r.losses.map(l => l.guests)).toEqual([1, 0])
  })

  it('tells no guest in HA from a read that failed', () => {
    expect(run({ a1: 1, b1: 1 }, [], { unmanaged: 7 })).toMatchObject({ state: 'none', unmanaged: 7 })
    expect(haMemory(null, ['a', 'b'], siteOf).state).toBe('unknown')
    expect(haMemory(undefined, ['a', 'b'], siteOf).state).toBe('unknown')
  })
})
