import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { FleetHistoryTooltip, FleetNodeHistory } from './FleetNodeHistory'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const vm = (node: string, vmid: number, connectionId = 'c1', pveNode = 'pve1') =>
  ({ node, link: 'recorded', connectionId, connectionName: connectionId === 'c1' ? 'PVE-PROD' : 'PVE-DR', pveNode, vmid, type: 'qemu' })
const ROWS = [{ time: 60, cpu: 0.2, mem: 1, maxmem: 2 }]
const CLUSTERS = [{ id: 'k1', name: 'alpha' }, { id: 'k2', name: 'beta' }]

/** node-vms answers per cluster from `byCluster` (a number = that HTTP error); the batch route answers rows for every path. */
function stub(byCluster: Record<string, unknown[] | number>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const m = /clusters\/([^/]+)\/node-vms$/.exec(url)
    if (m) {
      const v = byCluster[m[1]]
      return typeof v === 'number' ? { ok: false, status: v, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({ nodes: v }) }
    }
    const paths: string[] = JSON.parse(String(init?.body)).paths
    return { ok: true, status: 200, json: async () => ({ data: Object.fromEntries(paths.map(p => [p, ROWS])) }) }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const batchCalls = (m: ReturnType<typeof vi.fn>) => m.mock.calls.filter(c => String(c[0]).includes('/rrd/batch'))

describe('FleetNodeHistory', () => {
  it('graphs every node of every cluster, one history batch per Proxmox connection', async () => {
    const fetchMock = stub({ k1: [vm('cp-1', 101), vm('w-1', 102)], k2: [vm('cp-1', 201, 'c1', 'pve2'), vm('dr-1', 301, 'c2')] })
    renderWithProviders(<FleetNodeHistory clusters={CLUSTERS} />)
    expect(await screen.findByText('4 nodes on 2 clusters')).toBeTruthy()
    expect(screen.getByText('Node usage')).toBeTruthy()
    expect(screen.queryByText('cp-1')).toBeNull()
    await waitFor(() => expect(batchCalls(fetchMock)).toHaveLength(2))
    const bodies = Object.fromEntries(batchCalls(fetchMock).map(c => [String(c[0]), JSON.parse(String(c[1].body))]))
    expect(bodies['/api/v1/connections/c1/rrd/batch'].paths.sort()).toEqual(['/nodes/pve1/qemu/101', '/nodes/pve1/qemu/102', '/nodes/pve2/qemu/201'])
    expect(bodies['/api/v1/connections/c2/rrd/batch'].paths).toEqual(['/nodes/pve1/qemu/301'])
  })

  it('keeps graphing the other clusters when one cannot be read', async () => {
    const fetchMock = stub({ k1: 502, k2: [vm('b-1', 201)] })
    renderWithProviders(<FleetNodeHistory clusters={CLUSTERS} />)
    await waitFor(() => expect(batchCalls(fetchMock)).toHaveLength(1))
    expect(screen.getByText('1 node on 1 cluster')).toBeTruthy()
    expect(screen.getByLabelText('Not graphed: alpha, Nodes could not be read')).toBeTruthy()
  })

  it('names the nodes that are no Proxmox VM with why, beside the title', async () => {
    stub({ k1: [{ node: 'metal-1', link: 'none', reason: 'no_match' }], k2: [vm('b-1', 201)] })
    renderWithProviders(<FleetNodeHistory clusters={CLUSTERS} />)
    expect(await screen.findByLabelText('Not graphed: alpha · metal-1, No Proxmox VM of this name')).toBeTruthy()
  })

  it('says so and asks no history when no node is a Proxmox VM', async () => {
    const fetchMock = stub({ k1: [{ node: 'metal-1', link: 'none', reason: 'no_match' }], k2: [] })
    renderWithProviders(<FleetNodeHistory clusters={CLUSTERS} />)
    expect(await screen.findByText('No node of these clusters is a known Proxmox VM.')).toBeTruthy()
    expect(batchCalls(fetchMock)).toHaveLength(0)
  })

  it('asks again for another period, and switches metric without asking', async () => {
    const fetchMock = stub({ k1: [vm('cp-1', 101)], k2: [vm('b-1', 201, 'c2')] })
    renderWithProviders(<FleetNodeHistory clusters={CLUSTERS} />)
    await waitFor(() => expect(batchCalls(fetchMock)).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: '7 d' }))
    await waitFor(() => expect(batchCalls(fetchMock)).toHaveLength(4))
    expect(JSON.parse(String(batchCalls(fetchMock)[3][1].body)).timeframe).toBe('week')
    fireEvent.click(screen.getByRole('button', { name: 'Network' }))
    expect(batchCalls(fetchMock)).toHaveLength(4)
  })

  it('does not ask Proxmox again when the page re-renders or reorders the same clusters', async () => {
    const fetchMock = stub({ k1: [vm('cp-1', 101)], k2: [vm('b-1', 201, 'c2')] })
    const { rerender } = renderWithProviders(<FleetNodeHistory clusters={CLUSTERS} />)
    await waitFor(() => expect(batchCalls(fetchMock)).toHaveLength(2))
    rerender(<FleetNodeHistory clusters={CLUSTERS.map(k => ({ ...k })).reverse()} />)
    await new Promise(r => setTimeout(r, 50))
    expect(batchCalls(fetchMock)).toHaveLength(2)
    expect(fetchMock.mock.calls.filter(c => String(c[0]).endsWith('/node-vms'))).toHaveLength(2)
  })
})

describe('FleetHistoryTooltip', () => {
  const lines = new Map([
    ['k2/b-1', { clusterName: 'beta', vm: vm('b-1', 201) as any }],
    ['k1/cp-1', { clusterName: 'alpha', vm: vm('cp-1', 101) as any }],
    ['k1/w-1', { clusterName: 'alpha', vm: vm('w-1', 102) as any }],
  ])
  it('groups the nodes under their cluster, by name, the busiest node first, each with its VM', () => {
    renderWithProviders(
      <FleetHistoryTooltip active label={60} metric="cpu" lines={lines} payload={[
        { dataKey: 'k2/b-1', name: 'b-1', value: 50, color: '#111111' },
        { dataKey: 'k1/cp-1', name: 'cp-1', value: 10, color: '#222222' },
        { dataKey: 'k1/w-1', name: 'w-1', value: 30, color: '#333333' },
      ]} />,
    )
    const grid = document.querySelector('[data-testid=history-grid]')!
    // One table for all the clusters, so that their columns line up too.
    expect([...grid.children].map(r => r.getAttribute('data-testid') === 'history-row' ? [...r.children].map(c => c.textContent).join('|') : r.textContent)).toEqual([
      'alpha', '|w-1|PVE-PROD|pve1|VM 102|30%', '|cp-1|PVE-PROD|pve1|VM 101|10%', 'beta', '|b-1|PVE-PROD|pve1|VM 201|50%',
    ])
  })

  it('shows nothing when inactive', () => {
    const { container } = renderWithProviders(<FleetHistoryTooltip active={false} label={60} metric="net" lines={lines} payload={[]} />)
    expect(container.textContent).toBe('')
  })
})
