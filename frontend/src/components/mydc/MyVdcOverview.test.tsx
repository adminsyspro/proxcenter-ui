/**
 * Component tests for MyVdcOverview.tsx: usage of each storage (Task 16,
 * roadmap#309).
 *
 * The vDC's primary storage and each of its `storagePolicies` get a row,
 * keyed against `usage.usedStorageByStorage[storageId]` (absent means 0 used
 * so far). A policy with a non-null `quotaMb` also gets a bar; a storage
 * without a quota shows what the vDC uses on it, alone.
 *
 * The heavy sibling cards (per-VM metrics charts, DC map, green-IT) all do
 * their own fetches and are mocked out here so this test stays isolated to
 * the new quota-tier block; QuotaDonut has no side effects and is left real.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { cleanup, fireEvent, within } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

// The 7 quota donuts above are CircularProgress, which also carries
// role="progressbar", so scope down to the new LinearProgress tier bar.
function tierBar(): HTMLElement {
  const bar = screen.getAllByRole('progressbar').find(el => el.className.includes('MuiLinearProgress'))

  if (!bar) throw new Error('No LinearProgress tier bar found')

  return bar
}

vi.mock('./MyVmsMetricsCharts', () => ({
  default: ({ metrics, table }: { metrics?: string[]; table?: string }) => (
    <div data-testid="vm-charts" data-table={table}>{(metrics ?? []).join(',')}</div>
  ),
}))
vi.mock('./MyDatacentersMapCard', () => ({ default: () => null }))
vi.mock('./MyVnetsCard', () => ({ default: ({ vdcId }: { vdcId: string }) => <div data-testid="my-vnets-card">{vdcId}</div> }))
vi.mock('./MyStorageForecastCard', () => ({
  default: ({ quotaMb, usedMb }: { quotaMb: number | null; usedMb: number }) => <div data-testid="my-storage-forecast">{`${usedMb}/${quotaMb}`}</div>,
}))
vi.mock('./MyGreenCard', () => ({ default: () => null }))
vi.mock('./MyGpuCard', () => ({ default: ({ vdcId }: { vdcId: string }) => <div data-testid="my-gpu-card">{vdcId}</div> }))
vi.mock('@/components/vdc/VdcUsageHistoryChart', () => ({
  default: ({ historyUrl }: { historyUrl: string }) => <div data-testid="usage-history-chart">{historyUrl}</div>,
}))

import MyVdcOverview from './MyVdcOverview'

const openTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }))

beforeEach(() => {
  window.localStorage.clear()
  window.history.replaceState(null, '', '/my-vdc')
})

function makeVdc(overrides: Record<string, unknown> = {}) {
  return {
    id: 'vdc-1',
    connectionId: 'conn-1',
    quota: {
      maxVcpus: null,
      maxRamMb: null,
      maxStorageMb: null,
      maxVms: null,
      maxSnapshots: null,
      maxBackups: null,
      maxVnets: null,
    },
    usage: {
      usedVcpus: 0,
      usedRamMb: 0,
      usedStorageMb: 0,
      usedVms: 0,
      usedSnapshots: 0,
      usedBackups: 0,
    },
    vnets: [],
    storagePolicies: [],
    ...overrides,
  }
}

describe('MyVdcOverview, network model (#904, roadmap#18)', () => {
  afterEach(cleanup)

  it('shows the tenant-provided edge and automatic VNIs by default', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)
    openTab('Network')
    expect(screen.getByText('Tenant provided edge')).toBeTruthy()
    expect(screen.getByText(/Pure L2 networks without IP configuration are allowed/)).toBeTruthy()
    expect(screen.getByText(/allocates the VNI of each network automatically/)).toBeTruthy()
  })

  it('shows the platform-provided edge and the assigned VNI range', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc({ edgeModel: 'platform', transport: { sharing: 'shared', vniRangeStart: 20000, vniRangeEnd: 20009 } })} />)
    openTab('Network')
    expect(screen.getByText('Platform provided edge')).toBeTruthy()
    expect(screen.getByText(/Every network must declare its subnet/)).toBeTruthy()
    expect(screen.getByText(/VNIs 20000 to 20009 are reserved for you/)).toBeTruthy()
  })

  it('shows a dedicated transport', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc({ transport: { sharing: 'dedicated' } })} />)
    openTab('Network')
    expect(screen.getByText('Dedicated transport')).toBeTruthy()
    expect(screen.getByText(/You choose the VNI of each VXLAN network/)).toBeTruthy()
  })
})

describe('MyVdcOverview, usage of each storage', () => {
  afterEach(cleanup)

  it('renders no storage section for a vDC with neither a primary storage nor a policy', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)

    expect(screen.queryByText('Usage by storage')).not.toBeInTheDocument()
  })

  it('shows what the vDC uses on its primary storage, without a bar when there is no quota', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc({
      primaryStorage: 'lvm-main',
      usage: { usedStorageMb: 0, usedStorageByStorage: { 'lvm-main': 1024 * 12 } },
    })} />)

    expect(screen.getByText('Usage by storage')).toBeInTheDocument()
    expect(screen.getByText('Primary storage "lvm-main"')).toBeInTheDocument()
    expect(screen.getByText('12.0 GB')).toBeInTheDocument()
    expect(screen.getAllByRole('progressbar').some(el => el.className.includes('MuiLinearProgress'))).toBe(false)
  })

  it('lists the primary storage first, then each policy, with or without a quota', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc({
      primaryStorage: 'lvm-main',
      storagePolicies: [
        { policyId: 'p1', name: 'Gold', storageId: 'ceph-gold', quotaMb: 1024 * 100 },
        { policyId: 'p2', name: 'Bronze', storageId: 'nfs-slow', quotaMb: null },
      ],
      usage: { usedStorageByStorage: { 'lvm-main': 1024 * 5, 'ceph-gold': 1024 * 50, 'nfs-slow': 1024 * 7 } },
    })} />)

    const captions = screen.getAllByText(/^(?:Primary storage ".*"|".*" tier usage)$/).map(el => el.textContent)
    expect(captions).toEqual(['Primary storage "lvm-main"', '"Gold" tier usage', '"Bronze" tier usage'])
    expect(screen.getByText('5.0 GB')).toBeInTheDocument()
    expect(screen.getByText('50.0 GB / 100.0 GB')).toBeInTheDocument()
    expect(screen.getByText('7.0 GB')).toBeInTheDocument()
    // Only Gold has a quota, so only Gold has a bar.
    expect(tierBar()).toHaveAttribute('aria-valuenow', '50')
    expect(screen.getAllByRole('progressbar').filter(el => el.className.includes('MuiLinearProgress'))).toHaveLength(1)
  })

  it('shows a storage once when a policy points at the primary storage', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc({
      primaryStorage: 'ceph-gold',
      storagePolicies: [{ policyId: 'p1', name: 'Gold', storageId: 'ceph-gold', quotaMb: 1024 * 100 }],
      usage: { usedStorageByStorage: { 'ceph-gold': 1024 * 20 } },
    })} />)

    expect(screen.queryByText(/^Primary storage/)).not.toBeInTheDocument()
    expect(screen.getByText('"Gold" tier usage')).toBeInTheDocument()
    expect(screen.getByText('20.0 GB / 100.0 GB')).toBeInTheDocument()
  })

  it('gives a bar to a tier with a quota, and only its figure to a tier without one', () => {
    const vdc = makeVdc({
      storagePolicies: [
        { policyId: 'p1', name: 'Gold', storageId: 'ceph-gold', quotaMb: 1024 * 100 },
        { policyId: 'p2', name: 'Bronze', storageId: 'nfs-slow', quotaMb: null },
      ],
      usage: {
        usedVcpus: 0,
        usedRamMb: 0,
        usedStorageMb: 0,
        usedVms: 0,
        usedSnapshots: 0,
        usedBackups: 0,
        usedStorageByStorage: { 'ceph-gold': 1024 * 90 },
      },
    })

    renderWithProviders(<MyVdcOverview vdc={vdc} />)

    expect(screen.getByText('Usage by storage')).toBeInTheDocument()
    expect(screen.getByText('"Gold" tier usage')).toBeInTheDocument()
    // Bronze carries no quota: its caption and what it uses, no bar.
    const bronzeRow = screen.getByText('"Bronze" tier usage').parentElement as HTMLElement
    expect(within(bronzeRow).getByText('0.0 GB')).toBeInTheDocument()

    // 90 GB used / 100 GB quota = 90%, at the error threshold.
    const bar = tierBar()

    expect(bar).toHaveAttribute('aria-valuenow', '90')
    expect(bar.className).toContain('colorError')
  })

  it('flags a tier already over its quota, where the clamped bar cannot say it', () => {
    const vdc = makeVdc({
      storagePolicies: [{ policyId: 'p1', name: 'Gold', storageId: 'ceph-gold', quotaMb: 1024 * 10 }],
      usage: {
        usedVcpus: 0,
        usedRamMb: 0,
        usedStorageMb: 0,
        usedVms: 0,
        usedSnapshots: 0,
        usedBackups: 0,
        usedStorageByStorage: { 'ceph-gold': 1024 * 40 },
      },
    })

    const { container } = renderWithProviders(<MyVdcOverview vdc={vdc} />)

    // 40 GB against a 10 GB quota: the bar saturates at 100 %, so the alert
    // icon and the figures are what carry the overshoot.
    expect(screen.getByText('40.0 GB / 10.0 GB')).toBeInTheDocument()
    expect(container.querySelector('i.ri-alarm-warning-line')).not.toBeNull()
    expect(tierBar()).toHaveAttribute('aria-valuenow', '100')
  })

  it('treats a tier with no recorded usage yet as 0%', () => {
    const vdc = makeVdc({
      storagePolicies: [
        { policyId: 'p1', name: 'Gold', storageId: 'ceph-gold', quotaMb: 1024 * 100 },
      ],
      // usedStorageByStorage entirely absent: the tier has never been used.
    })

    renderWithProviders(<MyVdcOverview vdc={vdc} />)

    const bar = tierBar()

    expect(bar).toHaveAttribute('aria-valuenow', '0')
    expect(bar.className).not.toContain('colorError')
  })
})

describe('MyVdcOverview, usage history (#902)', () => {
  afterEach(cleanup)

  it('shows the usage history of this vDC through the tenant route', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc({ id: 'vdc/1' })} />)

    expect(screen.getByTestId('usage-history-chart')).toHaveTextContent('/api/v1/vdcs/vdc%2F1/usage/history')
  })
})

describe('MyVdcOverview, compute tab (#672)', () => {
  afterEach(() => cleanup())

  it('shows the CPU and RAM of the VMs, then the GPU card', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)
    openTab('Compute')
    const charts = screen.getByTestId('vm-charts')
    expect(charts.textContent).toBe('cpu,ram')
    const gpu = screen.getByTestId('my-gpu-card')
    expect(charts.compareDocumentPosition(gpu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(gpu.textContent).toBe('vdc-1')
  })
})

describe('MyVdcOverview, tabs', () => {
  afterEach(() => cleanup())

  it('offers the overview, compute, network, storage and CSR tabs', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)
    expect(screen.getAllByRole('tab').map((e) => e.textContent)).toEqual(['Overview', 'Compute', 'Network', 'Storage', 'CSR'])
  })

  it('shows the VM network I/O on the network tab and the disk I/O on the storage tab', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)
    openTab('Network')
    expect(screen.getByTestId('vm-charts').textContent).toBe('net')
    // The network model sits under the network I/O.
    const model = screen.getByTestId('vdc-network-model')
    expect(screen.getByTestId('vm-charts').compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    openTab('Storage')
    expect(screen.getByTestId('vm-charts').textContent).toBe('io')
  })

  it('puts the per-VM table of each tab under its charts', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)
    openTab('Compute')
    expect(screen.getByTestId('vm-charts').dataset.table).toBe('compute')
    openTab('Network')
    expect(screen.getByTestId('vm-charts').dataset.table).toBe('network')
    openTab('Storage')
    expect(screen.getByTestId('vm-charts').dataset.table).toBe('storage')
  })

  it('lists the networks of the vDC between the traffic and the network model', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)
    openTab('Network')
    const vnets = screen.getByTestId('my-vnets-card')

    expect(vnets.textContent).toBe('vdc-1')
    expect(screen.getByTestId('vm-charts').compareDocumentPosition(vnets) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(vnets.compareDocumentPosition(screen.getByTestId('vdc-network-model')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('opens the storage tab on the quota forecast, fed with the quota and the usage', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc({
      quota: { maxStorageMb: 51200 },
      usage: { usedStorageMb: 43008 },
    })} />)
    openTab('Storage')
    const forecast = screen.getByTestId('my-storage-forecast')

    expect(forecast.textContent).toBe('43008/51200')
    expect(forecast.compareDocumentPosition(screen.getByTestId('vm-charts')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('opens on the overview and mounts only the open tab', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('vm-charts')).toBeNull()
    expect(screen.queryByTestId('vdc-network-model')).toBeNull()
    expect(screen.queryByTestId('my-gpu-card')).toBeNull()
  })

  it('puts the tab in the URL and remembers it', () => {
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)
    openTab('Compute')
    expect(window.location.search).toBe('?tab=compute')
    expect(window.localStorage.getItem('myVdc.tab')).toBe('compute')
    expect(screen.queryByTestId('usage-history-chart')).toBeNull()
  })

  it('opens the tab of the URL, before the remembered one', () => {
    window.localStorage.setItem('myVdc.tab', 'compute')
    window.history.replaceState(null, '', '/my-vdc?tab=rse')
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)
    expect(screen.getByRole('tab', { name: 'CSR' })).toHaveAttribute('aria-selected', 'true')
  })

  it('falls back on the overview for an unknown tab', () => {
    window.history.replaceState(null, '', '/my-vdc?tab=placement')
    renderWithProviders(<MyVdcOverview vdc={makeVdc()} />)
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
  })
})
