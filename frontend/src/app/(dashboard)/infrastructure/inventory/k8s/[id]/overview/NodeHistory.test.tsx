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
    expect(await screen.findByText('1 node')).toBeTruthy()
    expect(screen.getByText('Node usage')).toBeTruthy()
    expect(screen.queryByText('cp-1')).toBeNull()
    await waitFor(() => expect(batchCalls(fetchMock)).toHaveLength(1))
    const [url, init] = batchCalls(fetchMock)[0]
    expect(url).toBe('/api/v1/connections/c1/rrd/batch')
    expect(JSON.parse(String(init.body))).toEqual({ paths: ['/nodes/pve1/qemu/101'], timeframe: 'hour' })
  })

  it('asks again for another period, and switches metric without asking', async () => {
    const fetchMock = stub([LINKED])
    renderWithProviders(<NodeHistory clusterId="k1" />)
    await screen.findByText('1 node')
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
    expect(screen.getByLabelText('Not graphed: metal-1, No Proxmox VM of this name')).toBeTruthy()
    expect(batchCalls(fetchMock)).toHaveLength(0)
  })

  it('names, beside the title, the unlinked nodes and those whose history did not come back, with why', async () => {
    stub([LINKED, { ...LINKED, node: 'w-1', vmid: 102 }, { node: 'w-2', link: 'none', reason: 'ambiguous' }])
    renderWithProviders(<NodeHistory clusterId="k1" />)
    expect(await screen.findByLabelText('Not graphed: w-2, Several VMs carry this name; w-1, History unavailable')).toBeTruthy()
  })

  it('says a node is out of sight or its Proxmox connection did not answer', async () => {
    stub([{ node: 'cp-1', link: 'none', reason: 'forbidden' }, { node: 'w-1', link: 'none', reason: 'connection_unavailable' }])
    renderWithProviders(<NodeHistory clusterId="k1" />)
    expect(await screen.findByLabelText('Not graphed: cp-1, You may not see its VM; w-1, Its Proxmox connection did not answer')).toBeTruthy()
  })

  it('says the node list could not be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502, json: async () => ({ error: 'unreachable' }) })))
    renderWithProviders(<NodeHistory clusterId="k1" />)
    expect(await screen.findByText('The nodes of the cluster could not be read.')).toBeTruthy()
  })
})

describe('HistoryTooltip', () => {
  it('details each node, the busiest first: Kubernetes node icon, colour, VM and value', () => {
    const vms = new Map([['cp-1', LINKED as any], ['w-1', { ...LINKED, node: 'w-1', pveNode: 'pve2', vmid: 102 } as any]])
    renderWithProviders(
      <HistoryTooltip active label={1796108760} metric="cpu" vms={vms} payload={[
        { dataKey: 'w-1', name: 'w-1', value: 8, color: '#8b5cf6' },
        { dataKey: 'cp-1', name: 'cp-1', value: 13.4, color: '#6366f1' },
      ]} />,
    )
    const rows = [...document.querySelectorAll('[data-testid=history-row]')]
    expect(rows.map(r => [...r.children].map(c => c.textContent))).toEqual([
      ['', 'cp-1', 'PVE-PROD', 'pve1', 'VM 101', '13%'],
      ['', 'w-1', 'PVE-PROD', 'pve2', 'VM 102', '8%'],
    ])
    // A table: one grid, six columns, the rows' cells lined up in them.
    expect(getComputedStyle(document.querySelector('[data-testid=history-grid]')!).gridTemplateColumns.split(' ')).toHaveLength(6)
    // The inventory's icons: a server for the Proxmox connection, the Proxmox logo for a Proxmox node, the VM's own.
    const [, , conn, host, vmCell] = [...rows[0].children]
    expect(conn.querySelector('i.ri-server-fill')).toBeTruthy()
    expect(host.querySelector('img[src^="/images/proxmox-logo"]')).toBeTruthy()
    expect(vmCell.querySelector('i.ri-computer-fill')).toBeTruthy()
    // All of one size.
    const sizes = [...rows[0].querySelectorAll('img, i')].map(e => (e as HTMLElement).style.fontSize || (e as HTMLElement).getAttribute('width') + 'px')
    expect(new Set(sizes)).toEqual(new Set(['13px']))
    expect(rows[0].querySelector(`img[src="${kindByApiKind('node')?.iconImg}"]`)).toBeTruthy()
  })

  it('shows bytes per second for network and nothing when inactive', () => {
    renderWithProviders(<HistoryTooltip active label={60} metric="net" vms={new Map()} payload={[{ dataKey: 'cp-1', name: 'cp-1', value: 2048, color: '#6366f1' }]} />)
    expect(screen.getByText('2.0 KiB/s')).toBeTruthy()
    cleanup()
    const { container } = renderWithProviders(<HistoryTooltip active={false} label={60} metric="net" vms={new Map()} payload={[]} />)
    expect(container.textContent).toBe('')
  })
})
