import { describe, expect, it } from 'vitest'
import type { TrafficEdge, TrafficNode, TrafficReport } from './model'
import { policyNameFor, suggestPolicy, type Selector } from './suggest'

/** An address of the test data, written by its bytes. */
const ip = (...bytes: number[]) => bytes.join('.')

const wl = (id: string, name: string, namespace: string): TrafficNode => ({ id, kind: 'workload', name, namespace, workloadKind: 'Deployment', system: false })
const edge = (source: string, target: string, over: Partial<TrafficEdge> = {}): TrafficEdge => ({
  id: `${source}>${target}`, source, target, kind: 'allowed', flows: 10, dropped: 0, ports: [{ protocol: 'TCP', port: 80, flows: 10, dropped: 0 }],
  dropReasons: [], deniedBy: [], remotes: [], services: [], lastSeen: 0, ...over,
})
const NODES: TrafficNode[] = [
  wl('w:shop/Deployment/catalog', 'catalog', 'shop'),
  wl('w:shop/Deployment/storefront', 'storefront', 'shop'),
  wl('w:bad/Deployment/scanner', 'scanner', 'bad'),
  wl('w:mon//prometheus', 'prometheus', 'mon'),
  wl('w:shop/Deployment/legacy', 'legacy', 'shop'),
  { id: 'p:shop/debug', kind: 'pod', name: 'debug', namespace: 'shop', system: false },
  { id: 'i:host', kind: 'identity', name: 'host', identity: 'host', system: true },
  { id: 'i:unmeshed', kind: 'identity', name: 'unmeshed', identity: 'unmeshed', system: false },
  { id: 'world', kind: 'world', name: 'world', system: false },
]
const T = 'w:shop/Deployment/catalog'
const EDGES: TrafficEdge[] = [
  edge('w:shop/Deployment/storefront', T, { ports: [{ protocol: 'TCP', port: 80, flows: 9, dropped: 0 }, { protocol: 'TCP', port: 81, flows: 1, dropped: 1 }] }),
  edge('w:bad/Deployment/scanner', T, { kind: 'blocked', flows: 5, dropped: 5 }),
  // Istio only: the source sidecar's count of a refused connection must not open it.
  edge('w:mon//prometheus', T, { flows: 0, ports: [], mesh: { protocol: 'http', requests: 4, errors: 0, mtls: 4, connections: 0 } }),
  edge('w:shop/Deployment/legacy', T),
  edge('p:shop/debug', T),
  edge('i:host', T),
  edge('i:unmeshed', T, { flows: 0, ports: [], mesh: { protocol: 'http', requests: 2, errors: 0, mtls: 0, connections: 0 } }),
  edge('world', T, { remotes: [ip(203, 0, 113, 7), 'api.example.com', '2001:db8::1'] }),
  edge('world', 'w:shop/Deployment/storefront'),
]
const report = (over: Partial<TrafficReport> = {}): TrafficReport => ({
  sources: ['hubble', 'istio'], window: '24h', flows: 50, since: 1_700_000_000_000, until: 1_700_000_060_000, replies: 0, unattributed: 0, lost: 0,
  nodes: NODES, edges: EDGES, truncated: false, coverage: true, ...over,
})
const SELECTORS = new Map<string, Selector>([
  ['shop/catalog', { app: 'catalog' }],
  ['shop/storefront', { app: 'storefront' }],
  ['bad/scanner', { app: 'scanner' }],
  ['mon/prometheus', { 'app.kubernetes.io/name': 'prometheus' }],
])

describe('policy suggestion', () => {
  it('allows each source that got through on the ports it used, never a blocked one', () => {
    const r = suggestPolicy(report(), 'shop', 'catalog', SELECTORS)
    if (!r.ok) throw new Error(r.error)
    const s = r.value
    expect(s.name).toBe('pxc-catalog-ingress')
    expect(s.allowed).toEqual([
      { id: 'w:shop/Deployment/storefront', name: 'storefront', namespace: 'shop', ports: ['TCP/80'] },
      { id: 'w:mon//prometheus', name: 'prometheus', namespace: 'mon', ports: [] },
      { id: 'world', name: 'world', ports: ['TCP/80'] },
    ])
    expect(s.skipped.map(k => [k.name, k.reason])).toEqual([['legacy', 'noSelector'], ['debug', 'noSelector'], ['host', 'identity'], ['unmeshed', 'unmeshed']])
    expect(s.policy).toMatchObject({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: { name: 'pxc-catalog-ingress', namespace: 'shop', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } },
      spec: {
        podSelector: { matchLabels: { app: 'catalog' } },
        policyTypes: ['Ingress'],
        ingress: [
          { from: [{ podSelector: { matchLabels: { app: 'storefront' } } }], ports: [{ protocol: 'TCP', port: 80 }] },
          { from: [{ podSelector: { matchLabels: { 'app.kubernetes.io/name': 'prometheus' } }, namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'mon' } } }] },
          { from: [{ ipBlock: { cidr: `${ip(203, 0, 113, 7)}/32` } }, { ipBlock: { cidr: '2001:db8::1/128' } }], ports: [{ protocol: 'TCP', port: 80 }] },
        ],
      },
    })
    expect((s.policy as any).metadata.annotations['proxcenter.io/observed']).toContain('istio 24h')
    expect(s).toMatchObject({ since: 1_700_000_000_000, until: 1_700_000_060_000, window: '24h', excluded: [] })
  })

  it('leaves out the sources asked, says what cannot be named, and refuses everything when nothing got through', () => {
    const r = suggestPolicy(report(), 'shop', 'catalog', SELECTORS, new Set(['world', 'w:shop/Deployment/storefront']))
    if (!r.ok) throw new Error(r.error)
    expect(r.value.allowed.map(a => a.name)).toEqual(['prometheus'])
    expect(r.value.excluded.map(a => a.name)).toEqual(['storefront', 'world'])
    const icmp = suggestPolicy(report({ edges: [edge('w:shop/Deployment/storefront', T, { ports: [{ protocol: 'ICMPv4', flows: 3, dropped: 0 }] }), edge('world', T, { remotes: ['api.example.com'] })] }), 'shop', 'catalog', SELECTORS)
    if (!icmp.ok) throw new Error(icmp.error)
    expect(icmp.value.skipped.map(k => k.reason)).toEqual(['icmp', 'names'])
    expect((icmp.value.policy as any).spec.ingress).toEqual([])
    const bare = suggestPolicy(report({ since: undefined, until: undefined, window: undefined, edges: [] }), 'shop', 'catalog', SELECTORS)
    expect(bare.ok && (bare.value.policy as any).metadata.annotations['proxcenter.io/observed']).toBe('')
  })

  it('needs the workload in the graph and a reusable selector, and never writes one for the cluster\'s plumbing', () => {
    const dns = { ...wl('w:kube-system/Deployment/coredns', 'coredns', 'kube-system'), system: true }
    const withDns = report({ nodes: [...NODES, dns], edges: [edge('w:shop/Deployment/storefront', dns.id)] })
    expect(suggestPolicy(withDns, 'kube-system', 'coredns', new Map([['kube-system/coredns', { 'k8s-app': 'kube-dns' }]]))).toEqual({ ok: false, error: 'system_workload' })
    expect(suggestPolicy(report(), 'shop', 'ghost', SELECTORS)).toEqual({ ok: false, error: 'not_found' })
    expect(suggestPolicy(report(), 'shop', 'legacy', SELECTORS)).toEqual({ ok: false, error: 'no_selector' })
  })

  it('names the policy after the workload, within the object name length', () => {
    expect(policyNameFor('web')).toBe('pxc-web-ingress')
    const long = policyNameFor('a'.repeat(80))
    expect(long.length).toBeLessThanOrEqual(63)
    expect(long.endsWith('-ingress')).toBe(true)
    expect(policyNameFor('a.b')).toBe('pxc-a-b-ingress')
    expect(policyNameFor(`${'x'.repeat(50)}----`)).toBe(`pxc-${'x'.repeat(50)}-ingress`)
  })
})
