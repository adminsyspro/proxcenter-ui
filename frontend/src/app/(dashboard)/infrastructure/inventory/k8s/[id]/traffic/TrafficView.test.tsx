import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, within } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import type { TrafficEdge, TrafficNode, TrafficReport } from '@/lib/k8s/traffic/model'
import { TrafficView } from './TrafficView'
import { edgeWidth, filterTraffic, nodeIcon, portsLabel, readErrorKey } from './trafficUi'

/** An address of the test data, written by its bytes. */
const ip = (...bytes: number[]) => bytes.join('.')

vi.mock('@xyflow/react/dist/style.css', () => ({}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const node = (id: string, over: Partial<TrafficNode> = {}): TrafficNode => ({ id, kind: 'workload', name: id, namespace: 'shop', workloadKind: 'Deployment', system: false, ...over })
const edge = (source: string, target: string, over: Partial<TrafficEdge> = {}): TrafficEdge => ({
  id: `${source}>${target}`, source, target, flows: 10, dropped: 0, ports: [{ protocol: 'TCP', port: 80, flows: 10, dropped: 0 }],
  dropReasons: [], deniedBy: [], remotes: [], services: [], lastSeen: 1_700_000_000_000, ...over,
})
const NODES = [
  node('storefront'), node('cart'), node('scanner', { namespace: 'intruder' }),
  node('coredns', { namespace: 'kube-system', system: true }),
  { id: 'i:host', kind: 'identity', name: 'host', identity: 'host', system: true } as TrafficNode,
  { id: 'world', kind: 'world', name: 'world', system: false } as TrafficNode,
]
const EDGES = [
  edge('scanner', 'cart', { flows: 6, dropped: 6, ports: [{ protocol: 'TCP', port: 6379, flows: 6, dropped: 6 }], dropReasons: [{ reason: 'Policy denied', count: 6 }], deniedBy: ['shop/cart-only'] }),
  edge('storefront', 'cart', { flows: 300 }),
  edge('storefront', 'world', { flows: 40, remotes: [ip(1, 1, 1, 1)], ports: [{ protocol: 'TCP', port: 80, flows: 30, dropped: 0 }, { protocol: 'TCP', port: 443, flows: 10, dropped: 0 }], http: { requests: 4, errors: 1 }, services: ['shop/web'] }),
  edge('i:host', 'coredns', { flows: 50, ports: [{ protocol: 'TCP', port: 8080, flows: 50, dropped: 0 }] }),
]
const report = (over: Partial<TrafficReport> = {}): TrafficReport => ({
  source: 'hubble', flows: 400, since: 1_700_000_000_000, until: 1_700_000_300_000, replies: 100, unattributed: 3, lost: 0,
  nodes: NODES, edges: EDGES, truncated: false, ...over,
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
  it('draws the graph without the cluster internals, and counts the drops shown', async () => {
    const fetchMock = stub(() => ({ body: report() }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    expect(await screen.findByText('400 flows')).toBeTruthy()
    expect(screen.getByText('6 dropped')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/k8s/clusters/c1/traffic', expect.anything())
    await waitFor(() => expect(screen.getByText('Outside the cluster')).toBeTruthy())
    expect(screen.getByText('storefront')).toBeTruthy()
    expect(screen.queryByText('Node (host)')).toBeNull()
    fireEvent.click(screen.getByRole('switch', { name: 'Cluster internals' }))
    expect(await screen.findByText('Node (host)')).toBeTruthy()
    expect(screen.getByText(/Replies are not counted/)).toBeTruthy()
  })

  it('lists the pairs, opens one with its ports, drop reasons and policies', async () => {
    stub(() => ({ body: report() }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="shop" />)
    await screen.findByText('400 flows')
    fireEvent.click(screen.getByRole('button', { name: 'List' }))
    const rows = await screen.findAllByRole('row')
    expect(rows).toHaveLength(4)
    expect(within(rows[1]).getByText('TCP/6379')).toBeTruthy()
    fireEvent.click(rows[1])
    const drawer = await screen.findByText('Traffic between two workloads')
    const paper = drawer.closest('.MuiDrawer-paper') as HTMLElement
    expect(within(paper).getByText('Policy denied')).toBeTruthy()
    expect(within(paper).getByText('shop/cart-only')).toBeTruthy()
    fireEvent.click(within(paper).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByText('Traffic between two workloads')).toBeNull())
    fireEvent.click(screen.getAllByRole('row')[3])
    const world = (await screen.findByText('Traffic between two workloads')).closest('.MuiDrawer-paper') as HTMLElement
    expect(within(world).getByText(ip(1, 1, 1, 1))).toBeTruthy()
    expect(within(world).getByText('4 requests, 1 errors')).toBeTruthy()
    expect(within(world).getByText('shop/web')).toBeTruthy()
  })

  it('filters on dropped traffic and on a name', async () => {
    stub(() => ({ body: report() }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    await screen.findByText('400 flows')
    fireEvent.click(screen.getByRole('button', { name: 'List' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search a name' }), { target: { value: 'zzz' } })
    expect(await screen.findByText('No traffic matches these filters.')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search a name' }), { target: { value: '' } })
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Flows' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Dropped only' }))
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2))
  })

  it('says why there is nothing to show', async () => {
    stub(() => ({ status: 403, body: { error: 'forbidden' } }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    expect(await screen.findByText(/pods\/portforward/)).toBeTruthy()
    cleanup()
    stub(() => ({ status: 502, body: { error: 'relay' } }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    expect(await screen.findByText(/Hubble Relay did not answer/)).toBeTruthy()
    cleanup()
    stub(() => ({ body: report({ edges: [], nodes: [], since: undefined, until: undefined, truncated: true }) }))
    renderWithProviders(<TrafficView clusterId="c1" namespace="" />)
    expect(await screen.findByText('Hubble has seen no traffic here yet.')).toBeTruthy()
    expect(screen.getByText(/the 300 busiest are kept/)).toBeTruthy()
    expect(screen.getByText("Hubble's latest flows. Replies are not counted.")).toBeTruthy()
  })
})

describe('traffic helpers', () => {
  it('keeps the edges a filter lets through and the nodes they use', () => {
    const all = filterTraffic({ nodes: NODES, edges: EDGES }, { system: true, dropsOnly: false, search: '' })
    expect(all.edges).toHaveLength(4)
    const app = filterTraffic({ nodes: NODES, edges: EDGES }, { system: false, dropsOnly: false, search: '' })
    expect(app.nodes.map(n => n.id)).toEqual(['storefront', 'cart', 'scanner', 'world'])
    expect(filterTraffic({ nodes: NODES, edges: EDGES }, { system: false, dropsOnly: true, search: '' }).edges).toHaveLength(1)
    expect(filterTraffic({ nodes: NODES, edges: EDGES }, { system: false, dropsOnly: false, search: 'INTRUDER' }).edges.map(e => e.id)).toEqual(['scanner>cart'])
  })

  it('picks icons, widths, port labels and error keys', () => {
    expect(nodeIcon({ kind: 'world' }).icon).toBe('ri-earth-line')
    expect(nodeIcon({ kind: 'identity', identity: 'kube-apiserver' }).icon).toBe('ri-command-line')
    expect(nodeIcon({ kind: 'identity', identity: 'other' }).icon).toBe('ri-shield-user-line')
    expect(nodeIcon({ kind: 'workload', workloadKind: 'Deployment' }).icon).toBeTruthy()
    expect(nodeIcon({ kind: 'workload', workloadKind: 'Unknown' }).icon).toBe('ri-box-3-line')
    expect(nodeIcon({ kind: 'pod' }).icon).toBeTruthy()
    expect(edgeWidth(0, 10)).toBe(1.5)
    expect(edgeWidth(10, 10)).toBeCloseTo(6, 5)
    expect(edgeWidth(5, 0)).toBe(1.5)
    const many = { ports: [1, 2, 3, 4, 5].map(p => ({ protocol: 'TCP', port: p, flows: 1, dropped: 0 })) }
    expect(portsLabel(many)).toBe('TCP/1, TCP/2, TCP/3 +2')
    expect(portsLabel({ ports: [{ protocol: 'ICMPv4', flows: 1, dropped: 0 }, { protocol: '', flows: 1, dropped: 0 }] })).toBe('ICMPv4, ?')
    expect(readErrorKey('forbidden')).toBe('forbidden')
    expect(readErrorKey('not_found')).toBe('notFound')
    expect(readErrorKey('relay')).toBe('relay')
    expect(readErrorKey('config')).toBe('unreachable')
  })
})
