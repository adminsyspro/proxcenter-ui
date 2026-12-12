import { describe, expect, it } from 'vitest'
import type { TrafficEdge, TrafficNode } from '@/lib/k8s/traffic/model'
import { CARD_W, facingSides, foldedId, placeTraffic, sidesOf, viewGraph } from './trafficLayout'

const node = (id: string, namespace?: string): TrafficNode => ({ id, kind: namespace ? 'workload' : 'world', name: id, ...(namespace ? { namespace } : {}), system: false })
const edge = (source: string, target: string, over: Partial<TrafficEdge> = {}): TrafficEdge => ({
  id: `${source}>${target}`, source, target, kind: 'allowed', flows: 5, dropped: 0, ports: [], dropReasons: [], deniedBy: [], remotes: [], services: [], lastSeen: 0, ...over,
})
const NODES = [node('web', 'shop'), node('db', 'shop'), node('scan', 'bad'), node('world')]
const EDGES = [edge('web', 'db'), edge('scan', 'db', { kind: 'blocked', dropped: 5 }), edge('scan', 'web', { kind: 'unprotected' }), edge('web', 'world')]

describe('traffic layout', () => {
  it('leaves the graph as is when nothing is folded', () => {
    const v = viewGraph(NODES, EDGES, new Set())
    expect(v.nodes.map(n => n.id)).toEqual(['web', 'db', 'scan', 'world'])
    expect(v.edges.map(e => e.pairs.length)).toEqual([1, 1, 1, 1])
  })

  it('merges the pairs of a folded namespace, the kind needing most attention winning', () => {
    const v = viewGraph(NODES, EDGES, new Set(['shop']))
    expect(v.nodes.map(n => n.id)).toEqual([foldedId('shop'), 'scan', 'world'])
    expect(v.nodes[0].folded).toMatchObject({ namespace: 'shop', internal: 1 })
    expect(v.nodes[0].folded!.members.map(m => m.id)).toEqual(['web', 'db'])
    const fromScan = v.edges.find(e => e.source === 'scan')!
    expect(fromScan).toMatchObject({ target: 'ns:shop', kind: 'blocked', flows: 10, dropped: 5 })
    expect(fromScan.pairs).toHaveLength(2)
  })

  it('puts workloads in frames, frames before their cards, nothing overlapping', () => {
    const v = viewGraph(NODES, EDGES, new Set())
    const placed = placeTraffic(v.nodes, v.edges, 'groups')
    expect(placed.filter(p => p.type === 'frame').map(p => p.frame!.namespace).sort()).toEqual(['bad', 'shop'])
    const shopAt = placed.findIndex(p => p.id === 'frame:shop')
    expect(placed.findIndex(p => p.id === 'web')).toBeGreaterThan(shopAt)
    expect(placed.find(p => p.id === 'web')?.parentId).toBe('frame:shop')
    expect(placed.find(p => p.id === 'world')?.parentId).toBeUndefined()
    const tops = placed.filter(p => !p.parentId)
    for (const a of tops) for (const b of tops) {
      if (a === b) continue
      const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y
      expect(apart).toBe(true)
    }
    const flat = placeTraffic(v.nodes, v.edges, 'workloads')
    expect(flat.every(p => p.type === 'card' && p.width === CARD_W)).toBe(true)
    expect(placeTraffic([], [], 'groups')).toEqual([])
  })

  it('draws a folded namespace as one card', () => {
    const v = viewGraph(NODES, EDGES, new Set(['shop']))
    expect(placeTraffic(v.nodes, v.edges, 'groups').find(p => p.id === 'ns:shop')?.type).toBe('folded')
  })

  it('leaves and enters cards by the sides facing each other', () => {
    expect(facingSides({ x: 0, y: 0 }, { x: 300, y: 20 })).toEqual({ source: 'right', target: 'left' })
    expect(facingSides({ x: 300, y: 0 }, { x: 0, y: 0 })).toEqual({ source: 'left', target: 'right' })
    expect(facingSides({ x: 0, y: 0 }, { x: 50, y: 200 })).toEqual({ source: 'bottom', target: 'top' })
    expect(facingSides({ x: 0, y: 200 }, { x: 50, y: 0 })).toEqual({ source: 'top', target: 'bottom' })
    const placed = placeTraffic(viewGraph(NODES, EDGES, new Set()).nodes, viewGraph(NODES, EDGES, new Set()).edges, 'groups')
    const centres = sidesOf(placed)
    const web = placed.find(p => p.id === 'web')!
    const frame = placed.find(p => p.id === web.parentId)!
    expect(centres.get('web')).toEqual({ x: frame.x + web.x + web.width / 2, y: frame.y + web.y + web.height / 2 })
  })
})
