import { describe, it, expect, vi, afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen, fireEvent, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { K8sTopologyView } from './K8sTopologyView'
import type { K8sTopologyData, K8sTopologyResource } from '@/lib/k8s/topologyTypes'

// The canvas imports ReactFlow's stylesheet; jsdom has no use for real CSS.
vi.mock('@xyflow/react/dist/style.css', () => ({}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const res = (ns: string, kind: string, name: string, over: Partial<K8sTopologyResource> = {}): K8sTopologyResource =>
  ({ id: `${ns}/${kind}/${name}`, uid: `${ns}-${name}-${kind}`, kind: kind as never, name, namespace: ns, groupKey: `${ns}/${name}`, healthy: true, ...over })

// Five namespaces: more than the frames left open; shop is in trouble.
const DTO: K8sTopologyData = {
  namespaceMode: 'all',
  namespace: null,
  groups: ['a', 'b', 'c', 'd'].map(ns => ({ key: `${ns}/${ns}-app`, label: `${ns}-app`, namespace: ns, count: 1 })).concat([{ key: 'shop/web', label: 'web', namespace: 'shop', count: 3 }]),
  resources: [
    ...['a', 'b', 'c', 'd'].map(ns => res(ns, 'deployment', `${ns}-app`)),
    res('shop', 'deployment', 'web'),
    res('shop', 'podGroup', 'web', { podCount: 1, healthyCount: 0, healthy: false, reason: 'CrashLoopBackOff' }),
    res('shop', 'pvc', 'web-data', { groupKey: 'shop/web' }),
  ],
  edges: [
    { source: 'shop/deployment/web', target: 'shop/podGroup/web', rel: 'owns' },
    { source: 'shop/deployment/web', target: 'shop/pvc/web-data', rel: 'mounts' },
  ],
  infra: {
    bridgeStatus: 'enabled',
    external: false,
    hosts: [{ id: 'conn/pve2', hostName: 'pve2', connectionId: 'conn' }],
    k8sNodes: [{ uid: 'n1', id: 'node/n1', name: 'n1', ready: true, version: 'v1.30', hostId: 'conn/pve2', detailRef: { kind: 'node', name: 'n1' } }],
  },
  meta: {
    truncated: false,
    perKind: {},
    correlation: { bridgeStatus: 'enabled', attempted: 1, matched: 1, byKey: {}, unmapped: 0, ambiguous: 0, skippedOutOfScope: 0, vmScanCapped: false, configFetchFailed: 0 },
  },
}

function open() {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(DTO), { status: 200 })))
  renderWithProviders(<K8sTopologyView clusterId="c1" namespace="all" refreshTick={0} />)
}

// React Flow keeps its nodes hidden until it measures them, which jsdom never does,
// and a hidden element has no accessible name: frames are found by their label.
const frame = (name: string) => screen.findByLabelText(new RegExp(`^${name},`), { selector: 'button' })

describe('K8sTopologyView', () => {
  it('draws the cluster framed by namespace, the healthy namespaces folded', async () => {
    open()
    expect((await frame('shop')).getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('web-data')).toBeInTheDocument()
    const a = await frame('a')
    expect(a.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('a-app')).toBeNull()
    expect(screen.getAllByText('1 Deployment').length).toBeGreaterThan(0)
  })

  it('unfolds a namespace on a click on its frame', async () => {
    open()
    fireEvent.click(await frame('a'))
    await waitFor(() => expect(screen.getByText('a-app')).toBeInTheDocument())
  })

  it('opens the frame of what is searched', async () => {
    open()
    await frame('b')
    fireEvent.change(screen.getByRole('textbox', { name: 'Search the topology' }), { target: { value: 'b-app' } })
    await waitFor(() => expect(screen.getByText('b-app')).toBeInTheDocument())
  })

  it('frames by application on demand', async () => {
    open()
    await frame('shop')
    fireEvent.click(screen.getByRole('button', { name: 'Application' }))
    expect(await frame('web')).toBeInTheDocument()
  })

  it('keeps the network path alone in flow mode, and the kinds left ticked', async () => {
    open()
    await screen.findByText('web-data')
    fireEvent.click(screen.getByRole('button', { name: 'Network flow' }))
    await waitFor(() => expect(screen.queryByText('web-data')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Resources' }))
    await screen.findByText('web-data')
    const kinds = screen.getByRole('group', { name: 'Kinds' })
    fireEvent.click(within(kinds).getByRole('checkbox', { name: /PersistentVolumeClaims/ }))
    await waitFor(() => expect(screen.queryByText('web-data')).toBeNull())
  })

  it('shows the Proxmox hosts and their nodes on the Nodes tab', async () => {
    open()
    await frame('shop')
    fireEvent.click(screen.getByRole('button', { name: 'Nodes' }))
    expect(await screen.findByText('n1')).toBeInTheDocument()
  })

  it('keeps the frames unfolded and the kinds unticked when the cluster is read again', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(DTO), { status: 200 })))
    const { rerender } = renderWithProviders(<K8sTopologyView clusterId="c1" namespace="all" refreshTick={0} />)
    fireEvent.click(await frame('a'))
    await screen.findByText('a-app')
    fireEvent.click(within(screen.getByRole('group', { name: 'Kinds' })).getByRole('checkbox', { name: /PersistentVolumeClaims/ }))
    rerender(<K8sTopologyView clusterId="c1" namespace="all" refreshTick={1} />)
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('a-app')).toBeInTheDocument()
    expect(screen.queryByText('web-data')).toBeNull()
  })

  it('says when the search finds nothing, and which kinds could not be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...DTO, meta: { ...DTO.meta, perKind: { hpas: { listed: 0, capped: false, unreadable: true } } } }), { status: 200 })))
    renderWithProviders(<K8sTopologyView clusterId="c1" namespace="all" refreshTick={0} />)
    expect(await screen.findByText(/could not be read/)).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search the topology' }), { target: { value: 'nothing-here' } })
    expect(await screen.findByText('Nothing matches the search.')).toBeInTheDocument()
  })
})

