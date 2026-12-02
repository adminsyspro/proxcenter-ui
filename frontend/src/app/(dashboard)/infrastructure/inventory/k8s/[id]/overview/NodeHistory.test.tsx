import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { HistoryTooltip, NodeHistory } from './NodeHistory'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const LINKED = { node: 'cp-1', link: 'recorded', connectionId: 'c1', connectionName: 'PVE-PROD', pveNode: 'pve1', vmid: 101, type: 'qemu' }
const ROWS = [{ time: 60, cpu: 0.2, mem: 1, maxmem: 2 }]

/** node-vms answers `nodes`; the batch route answers rows for the paths in `withData`. */
function stub(nodes: unknown[], withData: string[] = ['/nodes/pve1/qemu/101']) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/node-vms')) return { ok: true, status: 200, json: async () => ({ nodes }) }
    const paths: string[] = JSON.parse(String(init?.body)).paths
    const data = Object.fromEntries(paths.filter(p => withData.includes(p)).map(p => [p, ROWS]))
    return { ok: true, status: 200, json: async () => ({ data }) }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const batchCalls = (m: ReturnType<typeof vi.fn>) => m.mock.calls.filter(c => String(c[0]).includes('/rrd/batch'))

describe('NodeHistory', () => {
  it('draws a grey chart while it finds the VMs, not a spinner', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    const { container } = renderWithProviders(<NodeHistory clusterId="c1" refreshTick={0} />)
    expect(container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0)
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('graphs the VM behind each node through the Proxmox history route', async () => {
    const fetchMock = stub([LINKED])
    renderWithProviders(<NodeHistory clusterId="k1" />)
    expect(await screen.findByText('PVE-PROD · pve1 · VM 101')).toBeTruthy()
    expect(screen.getByText('Node usage')).toBeTruthy()
    expect(screen.getByText('cp-1')).toBeTruthy()
    await waitFor(() => expect(batchCalls(fetchMock)).toHaveLength(1))
    const [url, init] = batchCalls(fetchMock)[0]
    expect(url).toBe('/api/v1/connections/c1/rrd/batch')
    expect(JSON.parse(String(init.body))).toEqual({ paths: ['/nodes/pve1/qemu/101'], timeframe: 'hour' })
  })

  it('asks again for another period, and switches metric without asking', async () => {
    const fetchMock = stub([LINKED])
    renderWithProviders(<NodeHistory clusterId="k1" />)
    await screen.findByText('PVE-PROD · pve1 · VM 101')
    fireEvent.click(screen.getByRole('button', { name: '7 d' }))
    await waitFor(() => expect(batchCalls(fetchMock)).toHaveLength(2))
    expect(JSON.parse(String(batchCalls(fetchMock)[1][1].body)).timeframe).toBe('week')
    fireEvent.click(screen.getByRole('button', { name: 'Network' }))
    expect(batchCalls(fetchMock)).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Network' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('says when no node of the cluster is a Proxmox VM', async () => {
    const fetchMock = stub([{ node: 'metal-1', link: 'none', reason: 'no_match' }])
    renderWithProviders(<NodeHistory clusterId="k1" />)
    expect(await screen.findByText('No node of this cluster is a known Proxmox VM.')).toBeTruthy()
    expect(screen.getByText('No Proxmox VM of this name')).toBeTruthy()
    expect(batchCalls(fetchMock)).toHaveLength(0)
  })

  it('marks a node whose history did not come back, and lists the unlinked ones with why', async () => {
    stub([LINKED, { ...LINKED, node: 'w-1', vmid: 102 }, { node: 'w-2', link: 'none', reason: 'ambiguous' }])
    renderWithProviders(<NodeHistory clusterId="k1" />)
    expect(await screen.findByText('History unavailable')).toBeTruthy()
    expect(screen.getByText('Several VMs carry this name')).toBeTruthy()
  })

  it('says a node is out of sight or its Proxmox connection did not answer', async () => {
    stub([{ node: 'cp-1', link: 'none', reason: 'forbidden' }, { node: 'w-1', link: 'none', reason: 'connection_unavailable' }])
    renderWithProviders(<NodeHistory clusterId="k1" />)
    expect(await screen.findByText('You may not see its VM')).toBeTruthy()
    expect(screen.getByText('Its Proxmox connection did not answer')).toBeTruthy()
  })

  it('says the node list could not be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502, json: async () => ({ error: 'unreachable' }) })))
    renderWithProviders(<NodeHistory clusterId="k1" />)
    expect(await screen.findByText('The nodes of the cluster could not be read.')).toBeTruthy()
  })
})

describe('HistoryTooltip', () => {
  it('names each node with the Kubernetes node icon, its colour and its value', () => {
    renderWithProviders(
      <HistoryTooltip active label={1796108760} metric="cpu" payload={[
        { dataKey: 'cp-1', name: 'cp-1', value: 13.4, color: '#6366f1' },
        { dataKey: 'w-1', name: 'w-1', value: 8, color: '#8b5cf6' },
      ]} />,
    )
    expect(screen.getByText('cp-1')).toBeTruthy()
    expect(screen.getByText('13%')).toBeTruthy()
    expect(screen.getByText('8%')).toBeTruthy()
    const icons = document.querySelectorAll('img')
    expect(icons).toHaveLength(2)
    expect(icons[0].getAttribute('src')).toBe(kindByApiKind('node')?.iconImg)
  })

  it('shows bytes per second for network and nothing when inactive', () => {
    renderWithProviders(<HistoryTooltip active label={60} metric="net" payload={[{ dataKey: 'cp-1', name: 'cp-1', value: 2048, color: '#6366f1' }]} />)
    expect(screen.getByText('2.0 KiB/s')).toBeTruthy()
    cleanup()
    const { container } = renderWithProviders(<HistoryTooltip active={false} label={60} metric="net" payload={[]} />)
    expect(container.textContent).toBe('')
  })
})
