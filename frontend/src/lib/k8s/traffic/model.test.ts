import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Flow } from './hubble'
import { buildTraffic, edgeKind, MAX_EDGES } from './model'
import { isolatingPolicies } from './policies'

/** An address of the test data, written by its bytes. */
const ip = (...bytes: number[]) => bytes.join('.')

/** Flows decoded from Hubble Relay on the lab: up to six of each kind (pair, verdict, reply). */
const FLOWS: Flow[] = JSON.parse(readFileSync(join(__dirname, '__fixtures__', 'flows-hub-cilium.json'), 'utf8'))

const flow = (over: Partial<Flow>): Flow => ({
  time: 1000, verdict: 'forwarded', protocol: 'TCP', port: 80, deniedBy: [], node: 'n1',
  source: { namespace: 'a', pod: 'web-1', ip: ip(10, 0, 0, 1), names: [], labels: ['k8s:app=web'], workload: { name: 'web', kind: 'Deployment' } },
  destination: { namespace: 'b', pod: 'api-1', ip: ip(10, 0, 0, 2), names: [], labels: ['k8s:app=api'], workload: { name: 'api', kind: 'Deployment' } },
  ...over,
})

describe('traffic graph', () => {
  it('turns the lab flows into one edge per pair, replies and unattributed frames left out', () => {
    const r = buildTraffic(FLOWS)
    expect(r).toMatchObject({ source: 'hubble', flows: 184, replies: 79, unattributed: 14, truncated: false, coverage: false, since: 1796018216512, until: 1796019337000 })
    expect(new Set(r.edges.map(e => e.kind))).toEqual(new Set(['blocked', 'unknown']))
    expect(r.nodes.map(n => n.id)).toContain('world')
    const refused = r.edges[0]
    expect(refused).toMatchObject({
      id: 'w:pxc-intruder/Deployment/scanner>w:pxc-shop/Deployment/cart',
      flows: 6,
      dropped: 6,
      ports: [{ protocol: 'TCP', port: 6379, flows: 6, dropped: 6 }],
      dropReasons: [{ reason: 'Policy denied', count: 6 }],
    })
    const out = r.edges.find(e => e.id === 'w:pxc-shop/Deployment/storefront>world')
    expect(out?.remotes).toEqual([ip(1, 1, 1, 1)])
    expect(out?.ports.map(p => p.port)).toEqual([80, 443])
    expect(r.edges.find(e => e.id === 'i:remote-node>i:health')?.ports.map(p => p.protocol)).toEqual(['TCP', 'ICMPv4'])
    const host = r.nodes.find(n => n.id === 'i:host')
    expect(host).toMatchObject({ kind: 'identity', identity: 'host', system: true })
    expect(r.nodes.find(n => n.id === 'w:kube-system/Deployment/coredns')?.system).toBe(true)
    expect(r.nodes.find(n => n.id === 'w:pxc-shop/Deployment/cart')).toMatchObject({ kind: 'workload', workloadKind: 'Deployment', namespace: 'pxc-shop', system: false })
  })

  it('keeps the flows from or to one namespace', () => {
    const r = buildTraffic(FLOWS, { namespace: 'pxc-intruder', lost: 3 })
    expect(r.edges.map(e => e.target)).toEqual(['w:pxc-shop/Deployment/cart', 'w:kube-system/Deployment/coredns', 'w:pxc-shop/Deployment/catalog'])
    expect(r.lost).toBe(3)
  })

  it('names bare pods, counts HTTP errors and keeps the services addressed', () => {
    const r = buildTraffic([
      flow({ source: { namespace: 'a', pod: 'debug', ip: ip(10, 0, 0, 9), names: [], labels: [] }, http: { code: 503, method: 'GET' }, destination: { namespace: 'b', pod: 'api-1', ip: '', names: [], labels: [], workload: { name: 'api', kind: 'Deployment' }, service: 'b/api' } }),
      flow({ source: { namespace: 'a', pod: 'debug', ip: ip(10, 0, 0, 9), names: [], labels: [] }, http: { code: 200, method: 'GET' }, time: 2000 }),
      flow({ source: { namespace: '', pod: '', ip: ip(8, 8, 8, 8), names: ['dns.google'], labels: [], reserved: 'world' }, port: 443 }),
    ])
    const pod = r.edges.find(e => e.source === 'p:a/debug')
    expect(pod).toMatchObject({ flows: 2, http: { requests: 2, errors: 1 }, services: ['b/api'], lastSeen: 2000 })
    expect(r.nodes.find(n => n.id === 'p:a/debug')).toMatchObject({ kind: 'pod', name: 'debug' })
    expect(r.edges.find(e => e.source === 'world')?.remotes).toEqual(['dns.google'])
  })

  it('keeps the busiest pairs, dropped ones first, when there are too many', () => {
    const many = Array.from({ length: MAX_EDGES + 5 }, (_, i) => flow({ destination: { namespace: 'b', pod: `p${i}`, ip: '', names: [], labels: [] } }))
    many.push(flow({ verdict: 'dropped', dropReason: 'Policy denied', destination: { namespace: 'b', pod: 'p0', ip: '', names: [], labels: [] } }))
    const r = buildTraffic(many)
    expect(r.truncated).toBe(true)
    expect(r.edges).toHaveLength(MAX_EDGES)
    expect(r.edges[0]).toMatchObject({ target: 'p:b/p0', dropped: 1 })
    expect(r.nodes).toHaveLength(MAX_EDGES + 1)
    expect(buildTraffic([])).toMatchObject({ flows: 0, edges: [], nodes: [] })
  })

  it('says which pairs a policy covers, from the isolation of their ends', () => {
    const policies = isolatingPolicies({
      networkPolicies: [{ metadata: { name: 'api-in', namespace: 'b' }, spec: { podSelector: { matchLabels: { app: 'api' } } } }],
    })
    const other = { namespace: 'c', pod: 'job-1', ip: '', names: [], labels: ['k8s:app=job'], workload: { name: 'job', kind: 'Job' } }
    const r = buildTraffic([
      flow({}),
      flow({ destination: other }),
      flow({ source: other, destination: other, verdict: 'dropped' }),
    ], { policies })
    expect(r.coverage).toBe(true)
    expect(r.nodes.find(n => n.id === 'w:b/Deployment/api')?.isolation).toEqual({ ingress: ['b/api-in'], egress: [] })
    expect(r.edges.map(e => [e.target, e.kind])).toEqual([
      ['w:c/Job/job', 'blocked'],
      ['w:b/Deployment/api', 'allowed'],
      ['w:c/Job/job', 'unprotected'],
    ])
  })

  it('names the kind of a pair', () => {
    const iso = (ingress: string[], egress: string[]) => ({ id: 'x', kind: 'workload' as const, name: 'x', system: false, isolation: { ingress, egress } })
    expect(edgeKind({ flows: 3, dropped: 3 }, iso([], []), iso([], []), false)).toBe('blocked')
    expect(edgeKind({ flows: 3, dropped: 1 }, iso([], []), iso([], []), false)).toBe('unknown')
    expect(edgeKind({ flows: 3, dropped: 0 }, iso([], ['p']), iso([], []), true)).toBe('allowed')
    expect(edgeKind({ flows: 3, dropped: 0 }, iso([], []), iso(['p'], []), true)).toBe('allowed')
    expect(edgeKind({ flows: 3, dropped: 0 }, iso(['p'], []), iso([], ['q']), true)).toBe('unprotected')
  })
})
