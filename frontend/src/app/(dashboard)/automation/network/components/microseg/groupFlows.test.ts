/**
 * A flow with a group at one end has no circle, no row and no column: the views of the zones leave it out and say how
 * many they left out.
 */

import { describe, expect, it } from 'vitest'

import { buildCompactGraph } from './compactGraph'
import { buildConstellationGraph } from './constellationGraph'
import { buildGuestView } from './guestViewModel'
import { filterInput, filterItems, mapFilter, zoneItemId } from './mapFilterModel'
import { demoInput, flow, zone } from './mapViewsTestKit'
import { buildMatrix } from './matrixModel'
import { buildZoneGraph, type MapEdgeData } from './zoneGraph'

const web = zone('zw', 'web')
const db = zone('zd', 'db')
const zones = [web, db]
const group = (id: string, over = {}) => flow(id, { src_zone_id: '', src_selection_id: 's1', dst_zone_id: 'zd', dst_selection_id: '', ...over })
const zoneFlow = flow('f1')
const input = (flows = [zoneFlow, group('g1'), group('g2', { src_selection_id: '', src_zone_id: 'zw', dst_zone_id: '', dst_selection_id: 's1' })]) => ({ zones, flows, suggestions: [] })

describe('the graphs leave a group flow out and count it', () => {
  it.each([
    ['groups', buildZoneGraph],
    ['compact', buildCompactGraph],
    ['constellation', buildConstellationGraph],
  ])('%s view: only the zone flow is an edge, two group flows are counted', (_name, build) => {
    const graph = build(input())
    expect(graph.hiddenGroupFlows).toBe(2)
    const edges = graph.edges.map(e => e.data as unknown as MapEdgeData)
    expect(edges).toHaveLength(1)
    expect(edges[0].flows.map(f => f.id)).toEqual(['f1'])
  })

  it('draws nothing from a group alone and counts it', () => {
    const graph = buildZoneGraph(input([group('g1')]))
    expect(graph.edges).toEqual([])
    expect(graph.hiddenGroupFlows).toBe(1)
  })

  it('says none when there is none', () => {
    expect(buildZoneGraph(input([zoneFlow])).hiddenGroupFlows).toBe(0)
  })

  it('guest view: counts them, draws no edge for them', () => {
    const graph = buildGuestView({ ...input([group('g1')]), centre: 'zd' })
    expect(graph.hiddenGroupFlows).toBe(1)
    expect(graph.edges).toEqual([])
  })

  it('adds the group flows a filter already took out', () => {
    expect(buildZoneGraph({ ...input([group('g1')]), hiddenGroupFlows: 3 }).hiddenGroupFlows).toBe(4)
  })
})

describe('the matrix', () => {
  it('has no cell for a group flow and counts it', () => {
    const m = buildMatrix(input())
    expect([...m.cells.values()].flatMap(c => c.flows.map(f => f.id))).toEqual(['f1'])
    expect(m.hiddenGroupFlows).toBe(2)
  })
})

describe('the filter', () => {
  it('takes a group flow of a picked zone out of the map and counts it', () => {
    const items = filterItems(demoInput().zones, [], null)
    const demo = demoInput()
    const picked = mapFilter(items.filter(i => i.id === zoneItemId('zd')), [], false)!
    const reduced = filterInput({ ...demo, flows: [...demo.flows, group('g1', { dst_zone_id: 'zd' })] }, picked)
    expect(reduced.flows.some(f => f.id === 'g1')).toBe(false)
    expect(reduced.flows.length).toBeGreaterThan(0)
    expect(reduced.hiddenGroupFlows).toBe(1)
  })

  it('keeps the zone a group flow ends on out of the zones it keeps when nothing else brings it', () => {
    const items = filterItems([web, db], [], null)
    const picked = mapFilter(items.filter(i => i.id === zoneItemId('zw')), [], false)!
    const reduced = filterInput({ ...input([group('g1')]), members: null }, picked)
    expect(reduced.zones.map(z => z.id)).toEqual(['zw'])
    expect(reduced.hiddenGroupFlows).toBe(0)
  })
})
