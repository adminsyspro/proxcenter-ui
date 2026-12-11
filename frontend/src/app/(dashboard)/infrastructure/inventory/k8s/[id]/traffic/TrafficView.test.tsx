import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, within } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import type { TrafficEdge, TrafficNode, TrafficReport } from '@/lib/k8s/traffic/model'
import { TrafficView } from './TrafficView'
import { TrafficPanel, type PanelContext } from './TrafficPanel'
import { edgeWidth, filterTraffic, mtlsState, nodeIcon, portsLabel, readErrorKey } from './trafficUi'

vi.mock('@xyflow/react/dist/style.css', () => ({}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

/** An address of the test data, written by its bytes. */
const ip = (...bytes: number[]) => bytes.join('.')

const node = (id: string, over: Partial<TrafficNode> = {}): TrafficNode => ({ id, kind: 'workload', name: id, namespace: 'shop', workloadKind: 'Deployment', system: false, isolation: { ingress: [], egress: [] }, ...over })
const edge = (source: string, target: string, over: Partial<TrafficEdge> = {}): TrafficEdge => ({
  id: `${source}>${target}`, source, target, kind: 'allowed', flows: 10, dropped: 0, ports: [{ protocol: 'TCP', port: 80, flows: 10, dropped: 0 }],
  dropReasons: [], deniedBy: [], remotes: [], services: [], lastSeen: 1_700_000_000_000, ...over,
})
const NODES = [
  node('storefront', { isolation: { ingress: [], egress: ['shop/storefront-egress'] } }),
  node('cart', { isolation: { ingress: ['shop/cart-in'], egress: [] } }),
  node('scanner', { namespace: 'intruder' }),
  node('coredns', { namespace: 'kube-system', system: true }),
  { id: 'i:host', kind: 'identity', name: 'host', identity: 'host', system: true } as TrafficNode,
  { id: 'world', kind: 'world', name: 'world', system: false } as TrafficNode,
]
const EDGES = [
  edge('scanner', 'cart', { kind: 'blocked', flows: 6, dropped: 6, ports: [{ protocol: 'TCP', port: 6379, flows: 6, dropped: 6 }], dropReasons: [{ reason: 'Policy denied', count: 6 }], deniedBy: ['shop/cart-in'] }),
  edge('storefront', 'cart', { flows: 300 }),
  edge('scanner', 'storefront', { kind: 'unprotected', flows: 20 }),
  edge('storefront', 'world', { flows: 40, remotes: [ip(1, 1, 1, 1)], ports: [{ protocol: 'TCP', port: 80, flows: 30, dropped: 0 }, { protocol: 'TCP', port: 443, flows: 10, dropped: 0 }], http: { requests: 4, errors: 1 }, services: ['shop/web'] }),
  edge('i:host', 'coredns', { kind: 'unprotected', flows: 50, ports: [{ protocol: 'TCP', port: 8080, flows: 50, dropped: 0 }] }),
]
const report = (over: Partial<TrafficReport> = {}): TrafficReport => ({
  sources: ['hubble'], flows: 400, since: 1_700_000_000_000, until: 1_700_000_300_000, replies: 100, unattributed: 3, lost: 0,
  nodes: NODES, edges: EDGES, truncated: false, coverage: true, ...over,
})

function stub(answer: (url: string) => { status?: number; body: unknown }) {
  const fetchMock = vi.fn(async (url: string) => {
    const a = answer(url)
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('TrafficView', () => {
  it('draws namespaces as frames, without the cluster internals, foldable', async () => {
    const fetchMock = stub(() => ({ body: report() }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    expect(await screen.findByText('400 flows')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/k8s/clusters/c1/traffic?window=15m', expect.anything())
    await waitFor(() => expect(screen.getByText('Outside the cluster')).toBeTruthy())
    expect(screen.getByText('intruder')).toBeTruthy()
    expect(screen.getByText('storefront')).toBeTruthy()
    expect(screen.queryByText('Node (host)')).toBeNull()
    fireEvent.click(screen.getByRole('switch', { name: 'Cluster internals' }))
    expect(await screen.findByText('Node (host)')).toBeTruthy()
    expect(screen.getByText(/Replies are not counted/)).toBeTruthy()
    // React Flow keeps its nodes out of the accessibility tree until it has measured them, which jsdom never does.
    fireEvent.click(document.querySelector('button[aria-label="Fold the namespace"]')!)
    await waitFor(() => expect(document.querySelector('button[aria-label="Unfold the namespace"]')).toBeTruthy())
  })

  it('lists the pairs and opens one in the side panel', async () => {
    stub(() => ({ body: report() }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="shop" />)
    await screen.findByText('400 flows')
    fireEvent.click(screen.getByRole('button', { name: 'List' }))
    expect(localStorage.getItem('pxc.k8s.traffic.mode')).toBe('list')
    const rows = await screen.findAllByRole('row')
    expect(rows).toHaveLength(5)
    expect(within(rows[1]).getByText('TCP/6379')).toBeTruthy()
    fireEvent.click(rows[1])
    expect(await screen.findByText('Traffic between two workloads')).toBeTruthy()
    expect(screen.getByText('Policy denied')).toBeTruthy()
    expect(screen.getByText('shop/cart-in')).toBeTruthy()
    const row = (re: RegExp) => screen.getAllByRole('row').find(r => re.test(r.textContent ?? ''))!
    fireEvent.click(row(/scanner.*storefront/))
    expect(await screen.findByText('None: allowed because nothing filters it')).toBeTruthy()
    fireEvent.click(row(/storefront.*Outside the cluster/))
    expect(await screen.findByText(ip(1, 1, 1, 1))).toBeTruthy()
    expect(screen.getByText('4 requests, 1 errors')).toBeTruthy()
    expect(screen.getByText('shop/storefront-egress')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByText('Traffic between two workloads')).toBeNull())
  })

  it('filters on the kind of pair and on a name', async () => {
    localStorage.setItem('pxc.k8s.traffic.mode', 'list')
    stub(() => ({ body: report() }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    await screen.findByText('400 flows')
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(5))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allowed by a rule' }))
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(3))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allowed by a rule' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search a name' }), { target: { value: 'zzz' } })
    expect(await screen.findByText('No traffic matches these filters.')).toBeTruthy()
  })

  it('says why there is nothing to show, and when the coverage is unknown', async () => {
    stub(() => ({ status: 403, body: { error: 'forbidden' } }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    expect(await screen.findByText(/pods\/portforward/)).toBeTruthy()
    cleanup()
    stub(() => ({ status: 502, body: { error: 'relay' } }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    expect(await screen.findByText(/Hubble Relay did not answer/)).toBeTruthy()
    cleanup()
    stub(() => ({ body: report({ edges: [], nodes: [], since: undefined, until: undefined, truncated: true, coverage: false }) }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    expect(await screen.findByText('Hubble has seen no traffic here yet.')).toBeTruthy()
    expect(screen.getByText(/the 300 busiest are kept/)).toBeTruthy()
    expect(screen.getByText(/network policies could not be read/)).toBeTruthy()
    expect(screen.getByText("Hubble's latest flows. Replies are not counted.")).toBeTruthy()
  })
})

describe('TrafficView with Istio', () => {
  const MESH = { protocol: 'http', requests: 576, errors: 6, mtls: 576, connections: 0, p95Ms: 0.7 }
  const meshReport = (over: Partial<TrafficReport> = {}) => report({
    sources: ['hubble', 'istio'], window: '15m',
    edges: [edge('storefront', 'cart', { flows: 30, mesh: MESH }), edge('scanner', 'cart', { kind: 'blocked', flows: 6, dropped: 6, mesh: { protocol: 'tcp', requests: 0, errors: 0, mtls: 0, connections: 9 } })],
    ...over,
  })

  it('shows the requests, the padlock, Istio\'s measures, and reads again over another window', async () => {
    localStorage.setItem('pxc.k8s.traffic.mode', 'list')
    const fetchMock = stub(() => ({ body: meshReport() }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    await screen.findByText('400 flows')
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/k8s/clusters/c1/traffic?window=15m', expect.anything())
    expect(screen.getByText('Requests')).toBeTruthy()
    expect(screen.getByText('576')).toBeTruthy()
    expect(screen.getByLabelText('All of it over mutual TLS')).toBeTruthy()
    expect(screen.getByLabelText('Not encrypted by the mesh')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('row').find(r => /storefront/.test(r.textContent ?? ''))!)
    expect(await screen.findByText('Istio (15 min)')).toBeTruthy()
    expect(screen.getByText('6 (1 %)')).toBeTruthy()
    expect(screen.getByText('0.7 ms')).toBeTruthy()
    expect(screen.getByText(/Istio: requests, errors and latency, 15 min window/)).toBeTruthy()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Istio window' }))
    fireEvent.click(await screen.findByRole('option', { name: '1 h' }))
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/k8s/clusters/c1/traffic?window=1h', expect.anything()))
  })

  it('counts requests when only Istio answered, and says which source failed', async () => {
    stub(() => ({ body: meshReport({ sources: ['istio'], failed: ['hubble'], flows: 0, since: undefined, until: undefined }) }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="shop" />)
    expect(await screen.findByText('576 requests')).toBeTruthy()
    expect(screen.getByText(/Hubble Relay could not be read this time/)).toBeTruthy()
    expect(screen.queryByText(/Hubble's latest flows/)).toBeNull()
  })
})

describe('TrafficPanel', () => {
  const onSelect = vi.fn()
  const ctx: PanelContext = {
    nodes: new Map(NODES.map(n => [n.id, n])), edges: EDGES, coverage: true, onSelect,
    labelOf: (n, id) => (n ? n.name : id), clusterId: 'c1', canManage: true, onApplied: vi.fn(),
  }

  it('shows how a workload is protected and the pairs it is part of', async () => {
    renderWithProviders(<TrafficPanel selection={{ type: 'node', id: 'cart' }} ctx={ctx} />)
    expect(screen.getByText('shop/cart-in')).toBeTruthy()
    expect(screen.getByText('Not protected: everything may leave')).toBeTruthy()
    expect(screen.getByText('Receives from (2)')).toBeTruthy()
    fireEvent.click(screen.getByText('scanner').closest('tr')!)
    expect(onSelect).toHaveBeenCalledWith({ type: 'edge', id: 'scanner>cart' })
    stub(() => ({ status: 404, body: { error: 'not_found' } }))
    // A labelled button in the panel, not a bare icon next to the close button.
    const suggest = screen.getByRole('button', { name: 'Suggest an ingress policy' })
    expect(suggest.textContent).toContain('Suggest an ingress policy')
    // Neutral at rest: the orange is for hover and selection only.
    expect(suggest.className).toMatch(/MuiButton-colorInherit/)
    expect(suggest.className).not.toMatch(/MuiButton-colorPrimary/)
    fireEvent.click(suggest)
    expect(await screen.findByText('Ingress policy suggested for cart')).toBeTruthy()
  })

  it('offers to remove a policy ProxCenter applied, to who may manage the cluster only', async () => {
    const catalog = node('catalog', { isolation: { ingress: ['shop/pxc-catalog-ingress'], egress: [], managed: ['shop/pxc-catalog-ingress'] } })
    const withPolicy = { ...ctx, nodes: new Map([...ctx.nodes, ['catalog', catalog]]) }
    const view = renderWithProviders(<TrafficPanel selection={{ type: 'node', id: 'catalog' }} ctx={{ ...withPolicy, canManage: false }} />)
    expect(screen.getByText('ProxCenter policy')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Remove the policy pxc-catalog-ingress' })).toBeNull()
    view.unmount()
    renderWithProviders(<TrafficPanel selection={{ type: 'node', id: 'catalog' }} ctx={withPolicy} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove the policy pxc-catalog-ingress' }))
    expect(await screen.findByText('Remove pxc-catalog-ingress?')).toBeTruthy()
  })

  it('offers no suggestion for the cluster\'s plumbing', () => {
    renderWithProviders(<TrafficPanel selection={{ type: 'node', id: 'coredns' }} ctx={ctx} />)
    expect(screen.queryByRole('button', { name: 'Suggest an ingress policy' })).toBeNull()
  })

  it('shows a namespace: its protected workloads, the traffic in, out and inside', () => {
    renderWithProviders(<TrafficPanel selection={{ type: 'namespace', namespace: 'shop' }} ctx={ctx} />)
    expect(screen.getByText('2/2')).toBeTruthy()
    expect(screen.getByText('Receives from (2)')).toBeTruthy()
    expect(screen.getAllByText('→ cart')).toHaveLength(2)
    expect(screen.getByText('→ storefront')).toBeTruthy()
    expect(screen.getByText('Sends to (1)')).toBeTruthy()
    expect(screen.getByText('Inside the namespace (1)')).toBeTruthy()
  })

  it('lists the pairs a folded namespace merges, five at a time', () => {
    const many = Array.from({ length: 7 }, (_, i) => edge('scanner', `w${i}`))
    renderWithProviders(<TrafficPanel selection={{ type: 'edge', id: 'scanner>ns:shop' }} mergedPairs={many} ctx={{ ...ctx, edges: [...EDGES, ...many] }} />)
    expect(screen.getByText('7 pairs')).toBeTruthy()
    expect(screen.getAllByRole('row')).toHaveLength(5)
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(screen.getAllByRole('row')).toHaveLength(2)
  })
})

describe('traffic helpers', () => {
  const kinds = new Set(['allowed', 'unprotected', 'blocked'] as const)
  it('keeps the edges a filter lets through and the nodes they use', () => {
    expect(filterTraffic({ nodes: NODES, edges: EDGES }, { system: true, kinds, search: '' }).edges).toHaveLength(5)
    const app = filterTraffic({ nodes: NODES, edges: EDGES }, { system: false, kinds, search: '' })
    expect(app.nodes.map(n => n.id)).toEqual(['storefront', 'cart', 'scanner', 'world'])
    expect(filterTraffic({ nodes: NODES, edges: EDGES }, { system: false, kinds: new Set(['blocked'] as const), search: '' }).edges).toHaveLength(1)
    expect(filterTraffic({ nodes: NODES, edges: EDGES }, { system: false, kinds, search: 'INTRUDER' }).edges.map(e => e.id)).toEqual(['scanner>cart', 'scanner>storefront'])
    const unknown = [edge('storefront', 'cart', { kind: 'unknown' })]
    expect(filterTraffic({ nodes: NODES, edges: unknown }, { system: false, kinds: new Set(), search: '' }).edges).toHaveLength(1)
  })

  it('picks icons, widths, port labels and error keys', () => {
    expect(nodeIcon({ kind: 'world' }).icon).toBe('ri-earth-line')
    expect(nodeIcon({ kind: 'identity', identity: 'kube-apiserver' }).icon).toBe('ri-command-line')
    expect(nodeIcon({ kind: 'identity', identity: 'other' }).icon).toBe('ri-shield-user-line')
    expect(nodeIcon({ kind: 'workload', workloadKind: 'Deployment' }).icon).toBeTruthy()
    expect(nodeIcon({ kind: 'workload', workloadKind: 'Unknown' }).icon).toBe('ri-box-3-line')
    expect(nodeIcon({ kind: 'pod' }).icon).toBeTruthy()
    expect(edgeWidth(0, 10)).toBe(1.25)
    expect(edgeWidth(10, 10)).toBeCloseTo(2.5, 5)
    expect(edgeWidth(5, 0)).toBe(1.25)
    const many = { ports: [1, 2, 3, 4, 5].map(p => ({ protocol: 'TCP', port: p, flows: 1, dropped: 0 })) }
    expect(portsLabel(many)).toBe('TCP/1, TCP/2, TCP/3 +2')
    expect(portsLabel({ ports: [{ protocol: 'ICMPv4', flows: 1, dropped: 0 }, { protocol: '', flows: 1, dropped: 0 }] })).toBe('ICMPv4, ?')
    expect(readErrorKey('forbidden')).toBe('forbidden')
    expect(readErrorKey('not_found')).toBe('notFound')
    expect(readErrorKey('relay')).toBe('relay')
    expect(readErrorKey('prometheus')).toBe('prometheus')
    expect(mtlsState(undefined)).toBeNull()
    expect(mtlsState({ requests: 0, connections: 0, mtls: 0 })).toBeNull()
    expect(mtlsState({ requests: 4, connections: 0, mtls: 4 })).toBe('all')
    expect(mtlsState({ requests: 4, connections: 2, mtls: 3 })).toBe('partial')
    expect(mtlsState({ requests: 0, connections: 2, mtls: 0 })).toBe('none')
    expect(readErrorKey('config')).toBe('unreachable')
  })
})
