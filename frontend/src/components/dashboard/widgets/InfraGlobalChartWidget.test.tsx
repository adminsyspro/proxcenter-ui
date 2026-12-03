import { describe, it, expect, afterEach, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { ResponsiveContainer } from 'recharts'
import { renderWithProviders, screen, waitFor, fireEvent } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

// jsdom gives every element a zero size, so the real ChartContainer never
// reaches the width it needs and renders nothing. Fixed dimensions let the
// chart body mount, as in the ZFS ARC widget test.
vi.mock('@/components/ChartContainer', () => ({
  default: ({ children }: { children: React.ReactElement }) => (
    <ResponsiveContainer width={600} height={300}>{children}</ResponsiveContainer>
  ),
}))

import InfraGlobalChartWidget, { ChartTooltip } from './InfraGlobalChartWidget'
import type { DashboardData } from '../types'

/**
 * Same bug class as #611: the connection filter is persisted in the widget
 * settings, so an empty chart used to replace the controls permanently — a
 * page reload restored the filter and landed straight back on "No data".
 */

// This project does not enable Vitest globals, so RTL's auto-cleanup is off.
afterEach(cleanup)

// connId mirrors connectionId, as in the real payload.
const data: DashboardData = {
  clusters: [{ id: 'c1', name: 'cluster-1' }, { id: 'c2', name: 'cluster-2' }],
  nodes: [
    { name: 'pve-01', node: 'pve-01', connectionId: 'c1', connId: 'c1' },
    { name: 'pve-02', node: 'pve-02', connectionId: 'c2', connId: 'c2' },
  ],
}

// The widget fetches one trends endpoint per selected connection.
const respondWith = (payload: unknown) =>
  server.use(
    http.post('/api/v1/connections/:connId/nodes/trends', () => HttpResponse.json({ data: payload })),
  )

const render = (settings: Record<string, unknown>) =>
  renderWithProviders(
    <InfraGlobalChartWidget
      data={data}
      loading={false}
      timeRange="1h"
      config={{ settings }}
      onUpdateSettings={() => {}}
    />,
  )

describe('InfraGlobalChartWidget empty states', () => {
  it('keeps its controls when the selected connection has no trend data', async () => {
    respondWith({})
    render({ selectedConnections: ['c2'] })

    expect(await screen.findByText('No results')).toBeInTheDocument()

    // The bug: the metric toggle and the connection filter used to vanish,
    // leaving no way to widen the selection back out.
    expect(screen.getByText('CPU')).toBeInTheDocument()
    expect(screen.getByText('RAM')).toBeInTheDocument()
    expect(screen.getByText('Reset')).toBeInTheDocument()
  })

  it('falls back to the plain no-data card when no filter is responsible', async () => {
    respondWith({})
    render({})

    expect(await screen.findByText('No data')).toBeInTheDocument()
    expect(screen.queryByText('Reset')).not.toBeInTheDocument()
  })

  it('renders the chart when the selected connection returns points', async () => {
    respondWith({ 'node:pve-02': [{ ts: 1, t: '10:00', cpu: 12, ram: 34 }] })
    render({ selectedConnections: ['c2'] })

    // Wait for the controls to actually mount: the widget paints a spinner
    // first, so asserting an absence here would pass before anything renders.
    expect(await screen.findByText('CPU')).toBeInTheDocument()
    expect(screen.queryByText('No results')).not.toBeInTheDocument()
  })

  it('plots a series per node and switches between CPU and RAM', async () => {
    respondWith({ 'node:pve-01': [{ ts: 1, t: '10:00', cpu: 12, ram: 34 }, { ts: 2, t: '10:01', cpu: 15, ram: 36 }] })
    const { container } = render({ selectedConnections: ['c1'] })

    await waitFor(() => expect(container.querySelector('.recharts-area')).not.toBeNull())
    fireEvent.click(screen.getByText('CPU'))

    expect(container.querySelector('.recharts-area')).not.toBeNull()
    expect(container.querySelector('#infra-grad-0')).not.toBeNull()
  })
})

describe('ChartTooltip', () => {
  it('stays silent until the chart is hovered', () => {
    const { container } = renderWithProviders(<ChartTooltip active={false} payload={[]} metric="cpu" isDark />)

    expect(container).toBeEmptyDOMElement()
  })

  it('lists the visible node series of the current metric', () => {
    renderWithProviders(
      <ChartTooltip
        active
        label="10:00"
        metric="ram"
        isDark={false}
        payload={[
          { dataKey: 'pve-01_ram', name: 'pve-01', value: 34, color: '#fff' },
          { dataKey: 'pve-02_ram', name: 'pve-02', value: 50, color: '#000', hide: true },
        ]}
      />,
    )

    expect(screen.getByText('RAM')).toBeInTheDocument()
    expect(screen.getByText('10:00')).toBeInTheDocument()
    expect(screen.getByText('pve-01')).toBeInTheDocument()
    expect(screen.getByText('34%')).toBeInTheDocument()
    expect(screen.queryByText('pve-02')).not.toBeInTheDocument()
  })
})
