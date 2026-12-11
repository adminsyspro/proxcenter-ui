import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { fleetOverview } from '@/lib/k8s/fleetOverview'
import type { FleetProblem } from '@/lib/k8s/fleet'
import { FleetOverviewPanel } from './FleetOverview'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const problem: FleetProblem = {
  clusterId: 'b', clusterName: 'lab-k3s', key: 'pod/web/web-1', kind: 'pod', namespace: 'web', name: 'web-1', reason: 'crashLoop', reasons: ['crashLoop'],
  severity: 'critical', pods: 1, firstSeen: '2026-12-10T10:00:00Z', lastSeen: '2026-12-10T10:00:00Z', alerted: false,
}
const overview = fleetOverview({
  clusters: [
    { id: 'a', name: 'demo-k3s', distro: 'k3s', source: 'deployed', version: 'v1.37.2+k3s1', healthState: 'healthy', healthDetail: { nodesReady: 1, nodesTotal: 1 }, proxmoxConnectionId: 'p' },
    { id: 'b', name: 'lab-k3s', distro: 'k3s', source: 'imported', version: 'v1.37.3+k3s1', healthState: 'degraded', healthDetail: { nodesReady: 2, nodesTotal: 2 }, proxmoxConnectionId: null },
  ],
  util: {
    a: { cpuUsedMilli: 500, cpuAllocMilli: 2000, memUsedBytes: 1, memAllocBytes: 4, cpuPct: 25, memPct: 25 },
    b: { cpuUsedMilli: 1500, cpuAllocMilli: 2000, memUsedBytes: 3, memAllocBytes: 4, cpuPct: 75, memPct: 75 },
  },
  pods: { a: { count: 10, running: 10, pending: 0, failed: 0 }, b: { count: 30, running: 27, pending: 2, failed: 1 } },
  problems: [problem],
  connectionNames: { p: 'PVE-PROD' },
})

function show() {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ nodes: [] }) })))
  const on = { tab: vi.fn(), cluster: vi.fn(), problem: vi.fn() }
  renderWithProviders(<FleetOverviewPanel overview={overview} problemsLoaded onTab={on.tab} onOpenCluster={on.cluster} onOpenProblem={on.problem} />)
  return on
}

describe('FleetOverviewPanel', () => {
  it('shows the key figures on dials, each opening its tab', () => {
    const on = show()
    const clusters = screen.getByRole('button', { name: /^Clusters/ })
    expect(clusters.textContent).toMatch(/1 healthy.*1 degraded/)
    expect(screen.getByRole('button', { name: /^Nodes/ }).textContent).toMatch(/3\/3/)
    expect(screen.getByRole('button', { name: /^Pods/ }).textContent).toMatch(/40.*37 running.*2 pending.*1 failed/)
    const problems = screen.getByRole('button', { name: /^Problems/ })
    expect(problems.textContent).toMatch(/1 critical.*0 warnings/)
    fireEvent.click(clusters)
    fireEvent.click(problems)
    expect(on.tab.mock.calls.map(c => c[0])).toEqual(['clusters', 'problems'])
  })

  it('lays the clusters out as tiles, those in trouble first, each opening its cluster', () => {
    const on = show()
    const tiles = within(screen.getByTestId('fleet-mosaic')).getAllByTestId('fleet-tile')
    expect(tiles[0].textContent).toMatch(/lab-k3s.*1.*v1\.37\.3\+k3s1.*Not on Proxmox/)
    expect(tiles[1].textContent).toMatch(/demo-k3s.*v1\.37\.2\+k3s1.*PVE-PROD/)
    fireEvent.click(tiles[0])
    expect(on.cluster).toHaveBeenCalledWith('b')
    fireEvent.click(screen.getByRole('button', { name: 'See the list' }))
    expect(on.tab).toHaveBeenCalledWith('clusters')
  })

  it('shows the fleet capacity on two dials', () => {
    show()
    const card = screen.getByTestId('fleet-capacity')
    expect(card.textContent).toMatch(/50%.*CPU.*2 of 4 cores/)
    expect(card.textContent).toMatch(/50%.*Memory/)
  })

  it('counts the problems by cause, lists the gravest, each opening its object, and all of them on the tab', () => {
    const on = show()
    const card = screen.getByTestId('fleet-top-problems')
    const causes = within(card).getByTestId('fleet-reasons')
    expect(causes.textContent).toMatch(/^1\s*CrashLoopBackOff/)
    fireEvent.click(within(causes).getByRole('button'))
    expect(on.tab).toHaveBeenLastCalledWith('problems')
    fireEvent.click(within(card).getByRole('button', { name: /web-1/ }))
    expect(on.problem).toHaveBeenCalledWith(problem)
    fireEvent.click(within(card).getByRole('button', { name: 'See all' }))
    expect(on.tab).toHaveBeenCalledWith('problems')
  })

  it('shows the Node usage graph of the fleet under the clusters', async () => {
    show()
    const graph = screen.getByTestId('fleet-node-usage')
    expect(within(graph).getByText('Node usage')).toBeTruthy()
    expect(await within(graph).findByText('No node of these clusters is a known Proxmox VM.')).toBeTruthy()
    expect(screen.getByTestId('fleet-mosaic').compareDocumentPosition(graph) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
