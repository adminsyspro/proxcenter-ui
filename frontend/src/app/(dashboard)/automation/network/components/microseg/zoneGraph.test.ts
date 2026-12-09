/**
 * buildZoneGraph is pure: zones, flows, observed flows and members in, React Flow nodes and edges out, with
 * positions that only depend on the input.
 */

import { describe, expect, it } from 'vitest'

import { MarkerType, type Edge, type Node } from '@xyflow/react'
import type { MicrosegException, MicrosegFlow, MicrosegSuggestion, MicrosegZone } from '@/lib/microseg/types'

import { crossesBox, crossesCircle, rectAround, rectHitsCircle, rectsOverlap, type Rect } from './edgeGeometry'
import {
  ALL_FLOWS, EDGE_COLORS, NODE_H, NODE_W, STALE_AFTER_MS, bareIp, buildZoneGraph, byGuestPair, edgeServices, filterEdgeAge, filterEdgeServices, filterEdges, focusSets, groupServices,
  lastSeenOf,
  type GuestNodeData, type MapEdgeData, type MapMember, type MoreNodeData, type ZoneNodeData,
} from './zoneGraph'
import { GAUGE_W } from './zoneGraphEdges'
import { GLYPH_Y, GUEST_H, GUEST_R, GUEST_W, MIN_R } from './zoneLayout'

const zone = (id: string, name: string, over: Partial<MicrosegZone> = {}): MicrosegZone => ({
  id, policy_id: 'p1', name, label: '', color: '#3b82f6', enforcement: 'guest', vnet_id: '', state: 'observe',
  isolate_members: false, observe_since: null, ...over,
})

const flow = (id: string, over: Partial<MicrosegFlow> = {}): MicrosegFlow => ({
  id, policy_id: 'p1', src_zone_id: 'zw', src_cidr: '', dst_zone_id: 'zd', dst_cidr: '', proto: 'tcp', dport: '443',
  comment: '', origin: 'manual', created_by: 'me', ...over,
})

const seen = (id: string, over: Partial<MicrosegSuggestion> = {}): MicrosegSuggestion => ({
  id, policy_id: 'p1', connection_id: 'c1', kind: 'would_block', src_key: 'k', src_ip: '', src_zone_id: 'zw', dst_ip: '', dst_zone_id: 'zd',
  proto: 'tcp', dport: '80', hits: 3, first_seen: '2026-11-02T10:00:00Z', last_seen: '2026-11-02T11:00:00Z', status: 'pending', ...over,
})

const member = (vmid: number, name: string, ips: string[] = [], over: Partial<MapMember> = {}): MapMember => ({
  key: `qemu/${vmid}`, name, vmid, node: 'pve1', type: 'qemu', status: 'running', ips, pending: false, ...over,
})

const web = zone('zw', 'web')
const db = zone('zd', 'db')
const app = zone('za', 'app')

const data = (e: Edge) => e.data as unknown as MapEdgeData
const byId = (nodes: Node[], id: string) => nodes.find(n => n.id === id)!

describe('zone circles and their guests', () => {
  it('draws a circle per zone with its member count, and no guest while the guests are unknown', () => {
    const { nodes } = buildZoneGraph({ zones: [web, db], flows: [], suggestions: [] })
    expect(nodes.map(n => n.type)).toEqual(['zone', 'zone'])
    const w = byId(nodes, 'zone:zw')
    expect((w.data as unknown as ZoneNodeData).members).toBeNull()
    expect(w.width).toBe(2 * MIN_R)
    expect(w.height).toBe(w.width)
  })

  it('puts the guests inside their circle, as its children, and grows the circle with them', () => {
    const many = Array.from({ length: 8 }, (_, i) => member(100 + i, `web-${i}`))
    const { nodes } = buildZoneGraph({ zones: [web, db], flows: [], suggestions: [], members: new Map([['zw', many], ['zd', [member(200, 'db-0')]]]) })
    const w = byId(nodes, 'zone:zw')
    const d = byId(nodes, 'zone:zd')
    expect(w.width!).toBeGreaterThan(d.width!)
    const guests = nodes.filter(n => n.parentId === 'zone:zw')
    expect(guests).toHaveLength(8)
    expect(nodes.indexOf(w)).toBeLessThan(Math.min(...guests.map(g => nodes.indexOf(g))))
    const r = w.width! / 2
    for (const g of guests) {
      expect(g.type).toBe('guest')
      expect(Math.hypot(g.position.x + GUEST_W / 2 - r, g.position.y + GUEST_H / 2 - r)).toBeLessThan(r)
    }
    expect((guests[0].data as unknown as GuestNodeData).member.name).toBe('web-0')
    expect((w.data as unknown as ZoneNodeData).members).toBe(8)
  })

  it('collapses past 12 members into the first 11 and a "+N" node', () => {
    const many = Array.from({ length: 30 }, (_, i) => member(100 + i, `g-${String(i).padStart(2, '0')}`))
    const { nodes } = buildZoneGraph({ zones: [web], flows: [], suggestions: [], members: new Map([['zw', many]]) })
    const children = nodes.filter(n => n.parentId === 'zone:zw')
    expect(children.filter(n => n.type === 'guest')).toHaveLength(11)
    const more = children.find(n => n.type === 'more')!
    expect((more.data as unknown as MoreNodeData).count).toBe(19)
    expect(more.id).toBe('more:zw')
    expect((byId(nodes, 'zone:zw').data as unknown as ZoneNodeData).members).toBe(30)
  })

  it('draws the running guests in no zone in their own circle, only when there are some', () => {
    const none = buildZoneGraph({ zones: [web], flows: [], suggestions: [], members: new Map(), unzoned: [] })
    expect(none.nodes.find(n => n.id === 'unzoned')).toBeUndefined()
    const { nodes } = buildZoneGraph({ zones: [web], flows: [], suggestions: [], members: new Map(), unzoned: [member(900, 'lost')] })
    expect(byId(nodes, 'unzoned').type).toBe('unzoned')
    expect(nodes.filter(n => n.parentId === 'unzoned')).toHaveLength(1)
  })

  it('draws a graph with no zone and no edge', () => {
    expect(buildZoneGraph({ zones: [], flows: [], suggestions: [] })).toEqual({ nodes: [], edges: [], hiddenGroupFlows: 0 })
  })
})

describe('allowed flows', () => {
  it('draws one green edge per ordered pair of zones, its label grouping the ports', () => {
    const { edges } = buildZoneGraph({
      zones: [web, db, app],
      flows: [flow('f1'), flow('f2', { dport: '8080' }), flow('f3', { dport: '22' }), flow('f4', { src_zone_id: 'zd', dst_zone_id: 'za', proto: 'udp', dport: '53' }), flow('f5', { src_zone_id: 'zd', dst_zone_id: 'za', dport: '5432' })],
      suggestions: [],
    })
    expect(edges).toHaveLength(2)
    const wd = edges.find(e => e.id === 'allowed:zone:zw>zone:zd')!
    expect(data(wd)).toMatchObject({ kind: 'allowed', label: 'SSH, HTTPS, HTTP-alt', count: 3, particle: true, color: EDGE_COLORS.allowed })
    expect(wd.style?.strokeDasharray).toBeUndefined()
    expect(data(edges.find(e => e.id === 'allowed:zone:zd>zone:za')!).label).toBe('PostgreSQL · DNS')
    expect((wd.markerEnd as { type: string }).type).toBe(MarkerType.ArrowClosed)
  })

  it('keeps the two directions of a pair apart, their labels too', () => {
    const { edges } = buildZoneGraph({ zones: [web, db], flows: [flow('f1'), flow('f2', { src_zone_id: 'zd', dst_zone_id: 'zw' })], suggestions: [] })
    expect(edges).toHaveLength(2)
    const [a, b] = edges.map(data)
    // The two edges run side by side: the middle of one is well away from the middle of the other.
    const mid = (d: MapEdgeData) => d.points[Math.floor(d.points.length / 2)]
    expect(Math.hypot(mid(a).x - mid(b).x, mid(a).y - mid(b).y)).toBeGreaterThanOrEqual(20)
    expect(rectsOverlap(rectAround({ x: a.label_x, y: a.label_y }, a.label_w, a.label_h), rectAround({ x: b.label_x, y: b.label_y }, b.label_w, b.label_h))).toBe(false)
  })

  it('draws a CIDR source from the Unknown / External box and a CIDR destination as a dashed grey edge to Outside', () => {
    const { nodes, edges } = buildZoneGraph({
      zones: [web, db],
      flows: [flow('f1', { src_zone_id: '', src_cidr: '203.0.113.0/24' }), flow('f2', { dst_zone_id: '', dst_cidr: '8.8.8.0/24', proto: 'udp', dport: '53' })],
      suggestions: [],
    })
    expect(byId(nodes, 'external').type).toBe('boundary')
    expect(byId(nodes, 'outside').type).toBe('boundary')
    const out = edges.find(e => e.id === 'outside:zone:zw>outside')!
    expect(data(out)).toMatchObject({ kind: 'outside', particle: false, color: EDGE_COLORS.outside })
    expect(out.style?.strokeDasharray).toBeTruthy()
    expect(edges.find(e => e.id === 'allowed:external>zone:zd')).toBeTruthy()
  })

  it('draws the flows of the draft that are not applied yet dotted, without particle', () => {
    const { edges } = buildZoneGraph({ zones: [web, db, app], flows: [flow('f1'), flow('f2', { dst_zone_id: 'za' })], suggestions: [], unapplied: new Set(['f2']) })
    const applied = edges.find(e => e.id === 'allowed:zone:zw>zone:zd')!
    const draft = edges.find(e => e.id === 'allowed:zone:zw>zone:za')!
    expect(data(applied).draft).toBe(false)
    expect(data(draft)).toMatchObject({ draft: true, particle: false })
    expect(draft.style?.strokeDasharray).toBe('1 5')
  })

  it('ignores a flow whose zone is gone, and a flow inside one zone', () => {
    const { edges } = buildZoneGraph({ zones: [web], flows: [flow('f1'), flow('f2', { dst_zone_id: 'zw' })], suggestions: [] })
    expect(edges).toHaveLength(0)
  })
})

describe('observed flows, guest to guest', () => {
  const members = new Map([
    ['zw', [member(100, 'web-1', ['10.0.1.1/24']), member(101, 'web-2', ['10.0.1.2'])]],
    ['zd', [member(200, 'db-1', ['10.0.2.1'])]],
  ])

  it('resolves the addresses of an observed flow to the guests it went between', () => {
    const { edges } = buildZoneGraph({ zones: [web, db], flows: [], suggestions: [seen('s1', { src_ip: '10.0.1.2', dst_ip: '10.0.2.1', dport: '5432' }), seen('s2', { src_ip: '10.0.1.2', dst_ip: '10.0.2.1', dport: '22' })], members })
    expect(edges.map(e => e.id)).toEqual(['unprotected:guest:zw:qemu/101>guest:zd:qemu/200'])
    expect(data(edges[0])).toMatchObject({ kind: 'unprotected', label: 'SSH, PostgreSQL', count: 2, small: true, fromGroup: 'zone:zw', toGroup: 'zone:zd', color: EDGE_COLORS.unprotected })
    expect(edges[0].style?.strokeDasharray).toBeTruthy()
    expect(data(edges[0]).observed.map(s => s.id)).toEqual(['s1', 's2'])
  })

  it('draws a blocked flow as a solid blue edge, above the allowed ones', () => {
    const { edges } = buildZoneGraph({ zones: [web, db], flows: [flow('f1')], suggestions: [seen('s1', { kind: 'blocked', src_ip: '10.0.1.1', dst_ip: '10.0.2.1' })], members })
    const blocked = edges.find(e => data(e).kind === 'blocked')!
    expect(blocked.id).toBe('blocked:guest:zw:qemu/100>guest:zd:qemu/200')
    expect(blocked.style?.stroke).toBe(EDGE_COLORS.blocked)
    expect(blocked.style?.strokeDasharray).toBeUndefined()
    expect(blocked.zIndex!).toBeGreaterThan(edges.find(e => data(e).kind === 'allowed')!.zIndex!)
    expect(data(blocked).particle).toBe(false)
  })

  it('falls back to the circle of the zone when the address is no drawn guest of it', () => {
    const { edges } = buildZoneGraph({ zones: [web, db], flows: [], suggestions: [seen('s1', { src_ip: '10.9.9.9', dst_ip: '10.0.2.1' })], members })
    expect(edges[0].source).toBe('zone:zw')
    expect(edges[0].target).toBe('guest:zd:qemu/200')
  })

  it('draws an unknown source from the Unknown / External box, and a guest in no zone from its guest node', () => {
    const { edges } = buildZoneGraph({
      zones: [web, db], flows: [], members, unzoned: [member(900, 'lost', ['10.9.0.1'])],
      suggestions: [seen('s1', { src_zone_id: '', src_ip: '203.0.113.9', dst_ip: '10.0.2.1' }), seen('s2', { src_zone_id: '', src_ip: '10.9.0.1', dst_ip: '10.0.2.1', dport: '22' })],
    })
    expect(edges.map(e => e.source).sort()).toEqual(['external', 'guest:unzoned:qemu/900'])
  })

  it('goes to the "+N" node for a guest the circle does not draw', () => {
    const many = Array.from({ length: 20 }, (_, i) => member(300 + i, `w-${String(i).padStart(2, '0')}`, [`10.0.3.${i}`]))
    const { edges } = buildZoneGraph({ zones: [web, db], flows: [], members: new Map([['zw', many], ['zd', []]]), suggestions: [seen('s1', { src_ip: '10.0.3.19' })] })
    expect(edges[0].source).toBe('more:zw')
  })

  it('ignores observed flows that are not pending, or whose destination is not a zone', () => {
    const { edges } = buildZoneGraph({ zones: [web, db], flows: [], suggestions: [seen('s1', { status: 'accepted' }), seen('s2', { status: 'dismissed' }), seen('s3', { dst_zone_id: '' })] })
    expect(edges).toHaveLength(0)
  })
})

describe('guest addresses', () => {
  it('writes one address one way: no prefix length, IPv6 lowercased and zero-compressed, IPv4-mapped as IPv4', () => {
    expect(bareIp(' 10.0.0.5/24 ')).toBe('10.0.0.5')
    expect(bareIp('2001:DB8:0:0:0:0:0:1/64')).toBe('2001:db8::1')
    expect(bareIp('2001:db8::0:1')).toBe('2001:db8::1')
    expect(bareIp('2001:0db8:0000:0001:0000:0000:0000:0001')).toBe('2001:db8:0:1::1')
    expect(bareIp('fe80::1%eth0')).toBe('fe80::1')
    expect(bareIp('::FFFF:10.0.0.5')).toBe('10.0.0.5')
    expect(bareIp('::ffff:a00:5')).toBe('10.0.0.5')
    expect(bareIp('64:ff9b::192.0.2.33')).toBe('64:ff9b::c000:221')
    expect(bareIp('::')).toBe('::')
    expect(bareIp('not:an:ip::x')).toBe('not:an:ip::x')
  })

  const twoZones = (zw: MapMember[]) => buildZoneGraph({
    zones: [web, db], flows: [], members: new Map([['zw', zw], ['zd', [member(200, 'db-1', ['fd00::2'])]]]),
    suggestions: [seen('s1', { src_ip: '10.0.1.9', dst_ip: 'FD00:0:0::2' })],
  })

  it('gives an address two guests share to the first by name, whatever the order of the inventory', () => {
    const a = member(101, 'alpha', ['10.0.1.9'])
    const b = member(100, 'beta', ['10.0.1.9'])
    expect(twoZones([b, a]).edges[0].source).toBe('guest:zw:qemu/101')
    expect(twoZones([a, b]).edges[0].source).toBe('guest:zw:qemu/101')
  })

  it('finds a guest by any of its addresses, IPv6 written another way included', () => {
    const { edges } = twoZones([member(100, 'web-1', ['192.168.1.1', '10.0.1.9/16', '2001:db8::5'])])
    expect(edges[0].source).toBe('guest:zw:qemu/100')
    expect(edges[0].target).toBe('guest:zd:qemu/200')
    const v6 = buildZoneGraph({
      zones: [web, db], flows: [], members: new Map([['zw', [member(100, 'web-1', ['2001:db8::5'])]], ['zd', []]]),
      suggestions: [seen('s1', { src_ip: '2001:DB8:0:0::5' })],
    })
    expect(v6.edges[0].source).toBe('guest:zw:qemu/100')
  })
})

describe('filters and focus', () => {
  const members = new Map([['zw', [member(100, 'web-1', ['10.0.1.1'])]], ['zd', [member(200, 'db-1', ['10.0.2.1'])]], ['za', []]])
  const graph = buildZoneGraph({
    zones: [web, db, app], members,
    flows: [flow('f1'), flow('f2', { src_zone_id: 'zd', dst_zone_id: 'za' }), flow('f3', { dst_zone_id: '', dst_cidr: '1.1.1.1/32' })],
    suggestions: [seen('s1', { src_ip: '10.0.1.1', dst_ip: '10.0.2.1' }), seen('s2', { kind: 'blocked', src_ip: '10.0.1.1', dst_ip: '10.0.2.1', dport: '22' })],
  })
  const kinds = (edges: Edge[]) => edges.map(e => data(e).kind).sort()

  it('lets through the kinds the three checkboxes keep, the flows to Outside with the allowed ones', () => {
    expect(kinds(filterEdges(graph.edges, ALL_FLOWS))).toEqual(['allowed', 'allowed', 'blocked', 'outside', 'unprotected'])
    expect(kinds(filterEdges(graph.edges, { ...ALL_FLOWS, allowed: false }))).toEqual(['blocked', 'unprotected'])
    expect(kinds(filterEdges(graph.edges, { ...ALL_FLOWS, unprotected: false }))).toEqual(['allowed', 'allowed', 'blocked', 'outside'])
    expect(kinds(filterEdges(graph.edges, { ...ALL_FLOWS, blocked: false }))).toEqual(['allowed', 'allowed', 'outside', 'unprotected'])
  })

  it('keeps a zone, its guests, its edges and their ends lit, nothing else', () => {
    const f = focusSets(graph, 'zone:za')!
    expect([...f.edges]).toEqual(['allowed:zone:zd>zone:za'])
    expect([...f.nodes].sort()).toEqual(['zone:za', 'zone:zd'])
    const w = focusSets(graph, 'zone:zw')!
    expect(w.nodes.has('guest:zw:qemu/100')).toBe(true)
    expect(w.nodes.has('guest:zd:qemu/200')).toBe(true)
    expect(w.nodes.has('outside')).toBe(true)
    expect(w.nodes.has('zone:za')).toBe(false)
  })

  it('keeps a guest, its edges, their ends and the circles of those lit', () => {
    const f = focusSets(graph, 'guest:zd:qemu/200')!
    expect([...f.edges].sort()).toEqual(['blocked:guest:zw:qemu/100>guest:zd:qemu/200', 'unprotected:guest:zw:qemu/100>guest:zd:qemu/200'])
    expect([...f.nodes].sort()).toEqual(['guest:zd:qemu/200', 'guest:zw:qemu/100', 'zone:zd', 'zone:zw'])
  })

  it('keeps an edge and its ends lit, and nothing is dimmed without a focus', () => {
    const f = focusSets(graph, 'allowed:zone:zw>zone:zd')!
    expect([...f.nodes].sort()).toEqual(['zone:zd', 'zone:zw'])
    expect(focusSets(graph, null)).toBeNull()
    expect(focusSets(graph, 'nothing')).toBeNull()
  })
})

describe('groupServices', () => {
  it('groups the ports of one protocol after its name, several protocols apart, ports in numeric order', () => {
    expect(groupServices(['tcp/42002', 'tcp/42001'])).toBe('tcp/42001, 42002')
    expect(groupServices(['udp/42001', 'tcp/42002'])).toBe('tcp 42002 · udp 42001')
    expect(groupServices(['icmp', 'tcp/42002', 'tcp/42001'])).toBe('icmp · tcp 42001, 42002')
    expect(groupServices(['icmp'])).toBe('icmp')
  })

  it('reads a known port as its name: one protocol, several protocols, a name with an unknown port or a range', () => {
    expect(groupServices(['tcp/8080', 'tcp/22'])).toBe('SSH, HTTP-alt')
    expect(groupServices(['udp/53', 'tcp/5432'])).toBe('PostgreSQL · DNS')
    expect(groupServices(['udp/53', 'tcp/53'])).toBe('DNS (tcp) · DNS (udp)')
    expect(groupServices(['udp/53', 'tcp/53', 'tcp/5432'])).toBe('DNS (tcp), PostgreSQL · DNS (udp)')
    expect(groupServices(['icmp', 'tcp/443', 'tcp/80'])).toBe('icmp · HTTP, HTTPS')
    expect(groupServices(['tcp/80,443', 'tcp/8000-8100'])).toBe('HTTP, HTTPS, tcp/8000-8100')
    expect(groupServices(['tcp/22', 'tcp/42001'])).toBe('SSH, tcp/42001')
    expect(groupServices(['tcp/5900', 'tcp/5901'])).toBe('VNC')
  })
})

describe('layout', () => {
  const zones = [web, db, app, zone('zc', 'cache'), zone('zq', 'queue')]
  const flows = [flow('f1', { dst_zone_id: 'za' }), flow('f2', { src_zone_id: 'za', dst_zone_id: 'zd' }), flow('f3', { src_cidr: '10.0.0.0/8', src_zone_id: '', dst_zone_id: 'zw' }), flow('f4', { src_zone_id: 'zd', dst_zone_id: '', dst_cidr: '8.8.8.8/32' })]

  it('is deterministic and does not depend on the order of the lists', () => {
    const a = buildZoneGraph({ zones, flows, suggestions: [] })
    const b = buildZoneGraph({ zones: [...zones].reverse(), flows: [...flows].reverse(), suggestions: [] })
    const sort = <T extends { id: string }>(l: T[]) => [...l].sort((x, y) => x.id.localeCompare(y.id))
    expect(sort(b.nodes)).toEqual(sort(a.nodes))
    expect(sort(b.edges)).toEqual(sort(a.edges))
  })

  it('reads left to right: External, then the zones by the column of their flows, Outside last', () => {
    const { nodes } = buildZoneGraph({ zones, flows, suggestions: [] })
    const x = (id: string) => { const n = byId(nodes, id); return n.position.x + (n.width ?? NODE_W) / 2 }
    expect(x('external')).toBeLessThan(x('zone:zw'))
    expect(x('zone:zw')).toBeLessThan(x('zone:za'))
    expect(x('zone:za')).toBeLessThan(x('zone:zd'))
    expect(x('zone:zd')).toBeLessThan(x('outside'))
    expect(x('zone:zc')).toBe(x('zone:zw'))
  })

  it.each([1, 3, 8, 20])('never lays two of %i circles on top of each other', count => {
    const many = Array.from({ length: count }, (_, i) => zone(`z${i}`, `zone-${String(i).padStart(2, '0')}`))
    const { nodes } = buildZoneGraph({ zones: many, flows: [], suggestions: [] })
    for (const [i, a] of nodes.entries()) {
      for (const b of nodes.slice(i + 1)) {
        const d = Math.hypot(a.position.x + a.width! / 2 - b.position.x - b.width! / 2, a.position.y + a.height! / 2 - b.position.y - b.height! / 2)
        expect(d, `${a.id} / ${b.id}`).toBeGreaterThan(a.width! / 2 + b.width! / 2)
      }
    }
  })
})

/** The demo-like map: 6 zones (8/8/6/4/4/2 members), External, the guests in no zone, Outside, 12 allowed flows, observed pairs. */
function demoGraph() {
  const names: Array<[string, string, number]> = [['zw', 'web', 8], ['zad', 'admin', 8], ['za', 'app', 6], ['zd', 'db', 4], ['zc', 'cache', 4], ['zm', 'monitoring', 2]]
  const zones = names.map(([id, name]) => zone(id, name))
  const members = new Map(names.map(([id, name, n], z) => [id, Array.from({ length: n }, (_, i) => member(100 * (z + 1) + i, `${name}-${i + 1}`, [`10.0.${z + 1}.${i + 1}`]))]))
  const flows = [
    flow('f01', { src_zone_id: '', src_cidr: '0.0.0.0/0', dst_zone_id: 'zw', dport: '443' }),
    flow('f02', { src_zone_id: '', src_cidr: '192.0.2.0/24', dst_zone_id: 'zad', dport: '22' }),
    flow('f03', { src_zone_id: 'zw', dst_zone_id: 'za', dport: '8080' }),
    flow('f04', { src_zone_id: 'zad', dst_zone_id: 'za', dport: '8080' }),
    flow('f05', { src_zone_id: 'zad', dst_zone_id: 'za', dport: '22' }),
    flow('f06', { src_zone_id: 'za', dst_zone_id: 'zw', dport: '9000' }),
    flow('f07', { src_zone_id: 'za', dst_zone_id: 'zd', dport: '5432' }),
    flow('f08', { src_zone_id: 'za', dst_zone_id: 'zc', dport: '6379' }),
    flow('f09', { src_zone_id: 'zm', dst_zone_id: 'za', dport: '9100' }),
    flow('f10', { src_zone_id: 'zm', dst_zone_id: 'zd', dport: '9187' }),
    flow('f11', { src_zone_id: 'zm', dst_zone_id: 'zc', dport: '9121' }),
    flow('f12', { src_zone_id: 'zd', dst_zone_id: '', dst_cidr: '10.99.0.0/16', proto: 'udp', dport: '53' }),
  ]
  const suggestions = [
    seen('s1', { src_zone_id: 'zw', src_ip: '10.0.1.1', dst_zone_id: 'zd', dst_ip: '10.0.4.1', dport: '5432' }),
    seen('s2', { src_zone_id: 'zad', src_ip: '10.0.2.2', dst_zone_id: 'zc', dst_ip: '10.0.5.1', dport: '6379' }),
    seen('s3', { kind: 'blocked', src_zone_id: '', src_ip: '203.0.113.9', dst_zone_id: 'zw', dst_ip: '10.0.1.3', dport: '3389' }),
    seen('s4', { src_zone_id: '', src_ip: '10.9.0.1', dst_zone_id: 'za', dst_ip: '10.0.3.2', dport: '8080' }),
  ]
  const unzoned = [member(900, 'lost-1', ['10.9.0.1']), member(901, 'lost-2'), member(902, 'lost-3')]
  return buildZoneGraph({ zones, flows, suggestions, members, unzoned })
}

describe('the demo-like map is readable', () => {
  const graph = demoGraph()
  const abs = new Map<string, { x: number; y: number }>()
  for (const n of graph.nodes) {
    const p = n.parentId ? abs.get(n.parentId)! : { x: 0, y: 0 }
    abs.set(n.id, { x: p.x + n.position.x, y: p.y + n.position.y })
  }
  const tops = graph.nodes.filter(n => !n.parentId)
  const circles = tops.filter(n => n.type !== 'boundary').map(n => ({ id: n.id, c: { x: abs.get(n.id)!.x + n.width! / 2, y: abs.get(n.id)!.y + n.height! / 2 }, r: n.width! / 2 }))
  const boxes = tops.filter(n => n.type === 'boundary').map(n => ({ id: n.id, c: { x: abs.get(n.id)!.x + NODE_W / 2, y: abs.get(n.id)!.y + NODE_H / 2 } }))
  const groupOf = (id: string) => graph.nodes.find(n => n.id === id)!.parentId ?? id

  it('has the nodes and edges it should', () => {
    expect(tops.map(n => n.id).sort()).toEqual(['external', 'outside', 'unzoned', 'zone:za', 'zone:zad', 'zone:zc', 'zone:zd', 'zone:zm', 'zone:zw'])
    expect(graph.nodes.filter(n => n.type === 'guest')).toHaveLength(8 + 8 + 6 + 4 + 4 + 2 + 3)
    expect(graph.edges.filter(e => ['allowed', 'outside'].includes(data(e).kind))).toHaveLength(11)
    expect(graph.edges.filter(e => ['unprotected', 'blocked'].includes(data(e).kind))).toHaveLength(4)
  })

  it('reads External -> web/admin/monitoring -> app -> db/cache -> Outside', () => {
    const cx = (id: string) => circles.find(c => c.id === id)?.c.x ?? boxes.find(b => b.id === id)!.c.x
    expect(cx('external')).toBeLessThan(cx('zone:zw'))
    expect(cx('zone:zw')).toBe(cx('zone:zad'))
    expect(cx('zone:zw')).toBe(cx('zone:zm'))
    expect(cx('zone:zw')).toBeLessThan(cx('zone:za'))
    expect(cx('zone:za')).toBeLessThan(cx('zone:zd'))
    expect(cx('zone:zd')).toBe(cx('zone:zc'))
    expect(cx('zone:zd')).toBeLessThan(cx('outside'))
  })

  it('lays no circle or box on another, and no guest on another', () => {
    for (const [i, a] of circles.entries()) {
      for (const b of circles.slice(i + 1)) expect(Math.hypot(a.c.x - b.c.x, a.c.y - b.c.y), `${a.id} ${b.id}`).toBeGreaterThan(a.r + b.r + 40)
      for (const b of boxes) expect(rectHitsCircle(rectAround(b.c, NODE_W, NODE_H), a.c, a.r, 20), `${a.id} ${b.id}`).toBe(false)
    }
    const guests = graph.nodes.filter(n => n.parentId)
    for (const [i, a] of guests.entries()) {
      for (const b of guests.slice(i + 1)) {
        const [pa, pb] = [abs.get(a.id)!, abs.get(b.id)!]
        expect(Math.abs(pa.x - pb.x) >= GUEST_W || Math.abs(pa.y - pb.y) >= GUEST_H, `${a.id} ${b.id}`).toBe(true)
      }
    }
  })

  it('draws no edge through a circle or a box it does not belong to', () => {
    const crossings: string[] = []
    for (const e of graph.edges) {
      const d = data(e)
      const own = new Set([groupOf(e.source), groupOf(e.target)])
      for (const c of circles) if (!own.has(c.id) && crossesCircle(d.points, c.c, c.r, 0)) crossings.push(`${e.id} through ${c.id}`)
      for (const b of boxes) if (!own.has(b.id) && crossesBox(d.points, b.c, NODE_W / 2, NODE_H / 2, 0)) crossings.push(`${e.id} through ${b.id}`)
    }
    expect(crossings).toEqual([])
  })

  it('starts and ends every edge on its own nodes', () => {
    for (const e of graph.edges) {
      const d = data(e)
      const at = (id: string) => {
        const n = graph.nodes.find(x => x.id === id)!
        const p = abs.get(id)!
        return n.parentId ? { x: p.x + GUEST_W / 2, y: p.y + GLYPH_Y, r: GUEST_R } : n.type === 'boundary' ? null : { x: p.x + n.width! / 2, y: p.y + n.height! / 2, r: n.width! / 2 }
      }
      for (const [id, point] of [[e.source, d.points[0]], [e.target, d.points[d.points.length - 1]]] as const) {
        const end = at(id)
        if (end) expect(Math.abs(Math.hypot(point.x - end.x, point.y - end.y) - end.r), `${e.id} at ${id}`).toBeLessThan(16)
      }
    }
  })

  it('lays no label on another label, on a circle or on a box', () => {
    const rects: Array<[string, Rect]> = graph.edges.map(e => [e.id, rectAround({ x: data(e).label_x, y: data(e).label_y }, data(e).label_w, data(e).label_h)])
    const problems: string[] = []
    for (const [i, [id, r]] of rects.entries()) {
      for (const [other, s] of rects.slice(i + 1)) if (rectsOverlap(r, s)) problems.push(`${id} / ${other}`)
      for (const c of circles) if (rectHitsCircle(r, c.c, c.r)) problems.push(`${id} on ${c.id}`)
      for (const b of boxes) if (rectsOverlap(r, rectAround(b.c, NODE_W, NODE_H))) problems.push(`${id} on ${b.id}`)
    }
    expect(problems).toEqual([])
  })
})

describe('outbound flows to Outside', () => {
  const to = (id: string, src: string) => flow(id, { src_zone_id: src, dst_zone_id: '', dst_cidr: '8.8.8.0/24', proto: 'udp', dport: '53' })
  const build = (zones: MicrosegZone[], flows: MicrosegFlow[]) => buildZoneGraph({ zones, flows, suggestions: [] })
  const outsideData = (g: ReturnType<typeof buildZoneGraph>) => byId(g.nodes, 'outside').data as { kind: string; egress?: string }

  it('draws a solid allowed edge when the source zone enforces its outbound traffic', () => {
    const g = build([zone('zw', 'web', { state: 'enforce', egress_state: 'enforce' }), db], [to('f1', 'zw')])
    const edge = g.edges.find(e => e.target === 'outside')!
    expect(data(edge).kind).toBe('allowed')
    expect(edge.style?.strokeDasharray).toBeUndefined()
    expect(outsideData(g).egress).toBe('applied')
  })

  it('draws a dashed edge when the source zone only observes it', () => {
    const g = build([zone('zw', 'web', { egress_state: 'observe' }), db], [to('f1', 'zw')])
    const edge = g.edges.find(e => e.target === 'outside')!
    expect(data(edge).kind).toBe('outside')
    expect(edge.style?.strokeDasharray).toBeTruthy()
    expect(outsideData(g).egress).toBe('observed')
  })

  it('says not applied on the Outside box while one flow to it is not controlled', () => {
    const g = build([zone('zw', 'web', { state: 'enforce', egress_state: 'enforce' }), zone('zd', 'db'), app], [to('f1', 'zw'), to('f2', 'zd')])
    expect(outsideData(g).egress).toBe('notApplied')
    expect(g.edges.filter(e => e.target === 'outside').map(e => data(e).kind).sort()).toEqual(['allowed', 'outside'])
  })
})

describe('the occurrences of an edge', () => {
  it('sums the log occurrences of an observed edge and has none on an allowed one', async () => {
    const { edgeHits } = await import('./zoneGraph')
    const seen = (hits: number) => ({ hits }) as unknown as import('@/lib/microseg/types').MicrosegSuggestion
    expect(edgeHits({ kind: 'blocked', observed: [seen(158), seen(1415)] })).toBe(1573)
    expect(edgeHits({ kind: 'unprotected', observed: [] })).toBe(0)
    expect(edgeHits({ kind: 'allowed', observed: [] })).toBeNull()
  })

  it('sizes the label for the occurrences as the page writes them, compact', async () => {
    const { shortHits } = await import('./zoneGraph')
    expect([shortHits(3), shortHits(999), shortHits(1415), shortHits(25_300), shortHits(2_400_000)]).toEqual(['3', '999', '1.4K', '25K', '2.4M'])
  })
})

describe('the exceptions between two zones', () => {
  const guest = (vmid: number, name = '') => ({ type: 'qemu' as const, vmid, name })
  const exception = (id: string, over: Partial<MicrosegException> = {}): MicrosegException => ({
    id, policy_id: 'p1', connection_id: 'c1', zone_id: 'zd', sources: [guest(101, 'web-1')], destinations: [guest(102, 'db-1')],
    services: [{ proto: 'tcp', dport: '5432' }], comment: '', created_by: 'me', ...over,
  })
  const members = new Map([['zw', [member(101, 'web-1'), member(103, 'web-2')]], ['zd', [member(102, 'db-1'), member(104, 'db-2')]]])
  const graph = (exceptions: MicrosegException[], flows: MicrosegFlow[] = [], zones = [web, db]) => buildZoneGraph({ zones, flows, suggestions: [], members, exceptions })

  it('adds an exception from another zone to the allowed link between the two zones', () => {
    const { edges } = graph([exception('x1')], [flow('f1')])
    expect(edges.map(e => e.id)).toEqual(['allowed:zone:zw>zone:zd'])
    expect(data(edges[0])).toMatchObject({ kind: 'allowed', label: 'HTTPS', exceptionCount: 1, count: 1, particle: true })
    expect(edges[0].style?.strokeDasharray).toBeUndefined()
  })

  it('draws a dashed green link of their own between two zones no flow links', () => {
    const { edges } = graph([exception('x1')])
    expect(edges.map(e => e.id)).toEqual(['exception:zone:zw>zone:zd'])
    expect(data(edges[0])).toMatchObject({ kind: 'exception', label: '', services: [], exceptionCount: 1, particle: false, small: false, color: EDGE_COLORS.allowed, hits: null })
    expect(EDGE_COLORS.exception).toBe(EDGE_COLORS.allowed)
    expect(edges[0].style?.strokeDasharray).toBe('6 4')
    // The label is sized for "1 exception".
    expect(data(edges[0]).label_w).toBeGreaterThan(60)
  })

  it('counts each exception once, whatever its guests, and not on the link the other way', () => {
    const { edges } = graph(
      [exception('x1', { sources: [guest(101), guest(103)], destinations: [guest(102), guest(104)] }), exception('x2')],
      [flow('f1', { src_zone_id: 'zd', dst_zone_id: 'zw' })],
    )
    expect(edges.map(e => e.id).sort()).toEqual(['allowed:zone:zd>zone:zw', 'exception:zone:zw>zone:zd'])
    expect(data(edges.find(e => e.id === 'exception:zone:zw>zone:zd')!).exceptionCount).toBe(2)
    expect(data(edges.find(e => e.id === 'allowed:zone:zd>zone:zw')!).exceptionCount).toBe(0)
    expect(data(edges.find(e => e.id === 'exception:zone:zw>zone:zd')!).exceptions.map(e => e.id)).toEqual(['x1', 'x2'])
    expect(data(edges.find(e => e.id === 'allowed:zone:zd>zone:zw')!).exceptions).toEqual([])
  })

  it('draws no link for an exception inside its zone', () => {
    expect(graph([exception('x1', { sources: [guest(104)] })]).edges).toEqual([])
  })

  it('draws nothing for a zone that is off, a destination that is no member, a source in no zone, or while the guests are unknown', () => {
    expect(graph([exception('x1')], [], [web, zone('zd', 'db', { state: 'disabled' })]).edges).toEqual([])
    expect(graph([exception('x1', { destinations: [guest(999)] })]).edges).toEqual([])
    expect(graph([exception('x1', { sources: [guest(999)] })]).edges).toEqual([])
    expect(buildZoneGraph({ zones: [web, db], flows: [], suggestions: [], members: null, exceptions: [exception('x1')] }).edges).toEqual([])
  })

  it('follows the Allowed checkbox', () => {
    const { edges } = graph([exception('x1')])
    expect(filterEdges(edges, { ...ALL_FLOWS, allowed: false })).toEqual([])
    expect(filterEdges(edges, { ...ALL_FLOWS, unprotected: false, blocked: false })).toHaveLength(1)
  })
})

describe('an observed flow drawn guest to guest', () => {
  const a = member(101, 'manu', ['10.0.4.1'])
  const b = member(102, 'manu-2', ['10.0.4.2'])
  const c = member(103, 'manu-3', ['10.0.4.3'])
  const members = new Map([['zd', [a, b, c]]])
  const ends = (e: Edge) => `${e.source.split(':').pop()} > ${e.target.split(':').pop()}`
  const observed = (suggestions: MicrosegSuggestion[]) => buildZoneGraph({ zones: [db], flows: [], suggestions, members })
    .edges.filter(e => data(e).kind !== 'allowed').map(e => `${ends(e)} = ${data(e).observed.map(o => `${o.id}:${o.hits}`).join(',')}`).sort((x, y) => x.localeCompare(y))

  it('splits the hits of a suggestion between the pairs of addresses it holds', () => {
    const s = seen('s1', { kind: 'blocked', proto: 'icmp', dport: '', src_zone_id: 'zd', src_ip: '10.0.4.1', dst_ip: '10.0.4.2', hits: 10, pairs: [{ src_ip: '10.0.4.1', dst_ip: '10.0.4.2', hits: 6 }, { src_ip: '10.0.4.3', dst_ip: '10.0.4.2', hits: 4 }] })
    expect(byGuestPair([s]).map(p => [p.id, p.src_ip, p.dst_ip, p.hits])).toEqual([['s1', '10.0.4.1', '10.0.4.2', 6], ['s1', '10.0.4.3', '10.0.4.2', 4]])
    expect(observed([s])).toEqual(['qemu/101 > qemu/102 = s1:6', 'qemu/103 > qemu/102 = s1:4'])
  })

  it('keeps on the sample pair the hits no pair holds: a row from before the pairs that gained some', () => {
    const s = seen('s1', { src_zone_id: 'zd', src_ip: '10.0.4.1', dst_ip: '10.0.4.2', hits: 100, pairs: [{ src_ip: '10.0.4.3', dst_ip: '10.0.4.2', hits: 4 }] })
    expect(observed([s])).toEqual(['qemu/101 > qemu/102 = s1:96', 'qemu/103 > qemu/102 = s1:4'])
    const both = { ...s, pairs: [{ src_ip: '10.0.4.1', dst_ip: '10.0.4.2', hits: 10 }, { src_ip: '10.0.4.3', dst_ip: '10.0.4.2', hits: 4 }] }
    expect(observed([both])).toEqual(['qemu/101 > qemu/102 = s1:96', 'qemu/103 > qemu/102 = s1:4'])
  })

  it('draws a suggestion without pairs as before, on its sample pair', () => {
    const s = seen('s1', { src_zone_id: 'zd', src_ip: '10.0.4.1', dst_ip: '10.0.4.2', hits: 7 })
    expect(byGuestPair([s])).toEqual([s])
    expect(byGuestPair([{ ...s, pairs: [] }])).toHaveLength(1)
    // A value that is no list of pairs is left out, never thrown on.
    const odd = [null, { src_ip: '10.0.4.3' }, { src_ip: '10.0.4.3', dst_ip: '10.0.4.2', hits: -2 }] as unknown as MicrosegSuggestion['pairs']
    expect(byGuestPair([{ ...s, pairs: odd }])).toEqual([{ ...s, pairs: odd }])
    expect(byGuestPair([{ ...s, pairs: 'x' as unknown as MicrosegSuggestion['pairs'] }])).toHaveLength(1)
    expect(observed([s])).toEqual(['qemu/101 > qemu/102 = s1:7'])
  })

  it('keeps one line on an edge for two pairs that end on the same nodes', () => {
    // Neither source is a known guest: both pairs start from the circle of the zone.
    const s = seen('s1', { src_zone_id: 'zw', src_ip: '10.0.1.1', dst_zone_id: 'zd', dst_ip: '10.0.4.2', hits: 9, pairs: [{ src_ip: '10.0.1.1', dst_ip: '10.0.4.2', hits: 5 }, { src_ip: '10.0.1.2', dst_ip: '10.0.4.2', hits: 4 }] })
    const edges = buildZoneGraph({ zones: [web, db], flows: [], suggestions: [s], members }).edges.filter(e => data(e).kind !== 'allowed')
    expect(edges).toHaveLength(1)
    expect(data(edges[0]).observed.map(o => [o.id, o.hits])).toEqual([['s1', 9]])
  })
})

describe('the services a map draws', () => {
  const members = new Map([['zw', [member(100, 'web-1', ['10.0.1.1'])]], ['zd', [member(200, 'db-1', ['10.0.4.1'])]]])
  const graph = buildZoneGraph({
    zones: [web, db],
    flows: [flow('f1', { dport: '443' }), flow('f2', { dport: '22' })],
    suggestions: [
      seen('s1', { src_ip: '10.0.1.1', dst_ip: '10.0.4.1', proto: 'icmp', dport: '', hits: 5 }),
      seen('s2', { src_ip: '10.0.1.1', dst_ip: '10.0.4.1', proto: 'tcp', dport: '5432', hits: 7 }),
    ],
    members,
  })
  const of = (edges: Edge[]) => edges.map(e => `${data(e).kind} ${data(e).label} ${data(e).hits ?? '-'}`).sort((a, b) => a.localeCompare(b))

  it('lists each service the edges carry once, as it reads', () => {
    expect(edgeServices(graph.edges).map(s => `${s.token}=${s.label}`)).toEqual(['tcp/443=HTTPS', 'icmp=icmp', 'tcp/5432=PostgreSQL', 'tcp/22=SSH'])
  })

  it('says the port of two services that read the same', () => {
    const twice = buildZoneGraph({ zones: [web, db], flows: [flow('f1', { dport: '8008' }), flow('f2', { dport: '8080' }), flow('f3', { dport: '22' })], suggestions: [], members })
    expect(edgeServices(twice.edges).map(s => s.label)).toEqual(['HTTP-alt (tcp/8008)', 'HTTP-alt (tcp/8080)', 'SSH'])
  })

  it('draws every edge when nothing is filtered', () => {
    expect(filterEdgeServices(graph.edges, null)).toBe(graph.edges)
    expect(of(graph.edges)).toEqual(['allowed SSH, HTTPS -', 'unprotected icmp · PostgreSQL 12'])
  })

  it('keeps of an edge the services shown, with their flows and their hits, and drops an edge left with none', () => {
    const icmp = filterEdgeServices(graph.edges, new Set(['icmp']))
    expect(of(icmp)).toEqual(['unprotected icmp 5'])
    expect(data(icmp[0]).observed.map(o => o.id)).toEqual(['s1'])
    expect(data(icmp[0]).count).toBe(1)

    const ssh = filterEdgeServices(graph.edges, new Set(['tcp/22', 'tcp/5432']))
    expect(of(ssh)).toEqual(['allowed SSH -', 'unprotected PostgreSQL 7'])
    expect(data(ssh.find(e => data(e).kind === 'allowed')!).flows.map(f => f.id)).toEqual(['f2'])
    expect(filterEdgeServices(graph.edges, new Set())).toEqual([])
  })
})

describe('how far back the observed flows of a map go', () => {
  const NOW = Date.parse('2026-11-18T15:00:00Z')
  const members = new Map([['zw', [member(100, 'web-1', ['10.0.1.1'])]], ['zd', [member(200, 'db-1', ['10.0.4.1'])]]])
  const graph = buildZoneGraph({
    zones: [web, db],
    flows: [flow('f1', { dport: '443' })],
    suggestions: [
      seen('recent', { src_ip: '10.0.1.1', dst_ip: '10.0.4.1', proto: 'icmp', dport: '', hits: 5, last_seen: '2026-11-18T14:50:00Z' }),
      seen('yesterday', { src_ip: '10.0.1.1', dst_ip: '10.0.4.1', proto: 'tcp', dport: '5432', hits: 7, last_seen: '2026-11-17T20:00:00Z' }),
      seen('undated', { src_ip: '10.0.1.1', dst_ip: '10.0.4.1', proto: 'udp', dport: '53', hits: 1, last_seen: '' }),
    ],
    members,
  })
  const of = (edges: Edge[]) => edges.map(e => `${data(e).kind} ${data(e).observed.map(o => o.id).join('+') || '-'} ${data(e).hits ?? '-'}`).sort((a, b) => a.localeCompare(b))

  it('draws every flow whenever it was seen, by default', () => {
    expect(filterEdgeAge(graph.edges, 'all', NOW)).toBe(graph.edges)
    expect(of(graph.edges)).toEqual(['allowed - -', 'unprotected recent+undated+yesterday 13'])
  })

  it('keeps of an observed edge the flows seen within the period, the ones with no date too, and leaves the allowed flows', () => {
    expect(of(filterEdgeAge(graph.edges, '1h', NOW))).toEqual(['allowed - -', 'unprotected recent+undated 6'])
    expect(of(filterEdgeAge(graph.edges, '24h', NOW))).toEqual(['allowed - -', 'unprotected recent+undated+yesterday 13'])
    const hour = filterEdgeAge(graph.edges, '1h', NOW).find(e => data(e).kind === 'unprotected')!
    expect(data(hour).services).toEqual(['icmp', 'udp/53'])
  })

  it('drops an observed edge none of whose flows was seen within the period', () => {
    const old = buildZoneGraph({ zones: [web, db], flows: [], suggestions: [seen('old', { src_ip: '10.0.1.1', dst_ip: '10.0.4.1', last_seen: '2026-11-10T00:00:00Z' })], members })
    expect(filterEdgeAge(old.edges, '7d', NOW)).toEqual([])
    expect(filterEdgeAge(old.edges, 'all', NOW)).toHaveLength(1)
  })

  it('tells when an edge was last seen: the latest of its flows, nothing for an allowed flow', () => {
    const observed = graph.edges.find(e => data(e).kind === 'unprotected')!
    expect(lastSeenOf(data(observed))).toBe(Date.parse('2026-11-18T14:50:00Z'))
    expect(NOW - lastSeenOf(data(observed))!).toBeLessThan(STALE_AFTER_MS)
    expect(lastSeenOf(data(graph.edges.find(e => data(e).kind === 'allowed')!))).toBeNull()
  })
})

describe('room for the volume gauge', () => {
  it('widens the label of an edge by the gauge once sFlow measures the map, one of a guest in no zone too', () => {
    const members = new Map([['zw', [member(100, 'web-1', ['10.0.0.1'])]], ['zd', [member(200, 'db-1', ['10.0.0.2'])]]])
    const input = { zones: [web, db], flows: [flow('f1')], suggestions: [seen('s1', { src_ip: '10.0.0.1', dst_ip: '10.0.0.2' })], members }
    const plain = buildZoneGraph(input).edges
    const gauged = buildZoneGraph({ ...input, gauges: true }).edges
    const width = (edges: Edge[], kind: string) => data(edges.find(e => data(e).kind === kind)!).label_w
    expect(width(gauged, 'allowed')).toBe(width(plain, 'allowed') + GAUGE_W)
    expect(width(gauged, 'unprotected')).toBe(width(plain, 'unprotected') + GAUGE_W)
    const unzoned = { ...input, members: new Map([['zd', [member(200, 'db-1', ['10.0.0.2'])]]]), unzoned: [member(100, 'loose', ['10.0.0.1'])], suggestions: [seen('s2', { src_zone_id: '', src_ip: '10.0.0.1', dst_ip: '10.0.0.2' })] }
    expect(width(buildZoneGraph({ ...unzoned, gauges: true }).edges, 'unprotected')).toBe(width(buildZoneGraph(unzoned).edges, 'unprotected') + GAUGE_W)
  })
})
