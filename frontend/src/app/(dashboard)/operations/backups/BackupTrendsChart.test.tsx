import React, { cloneElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'

import BackupTrendsChart from './BackupTrendsChart'

// jsdom has no layout: stand-ins call the callbacks the chart hands to
// Recharts (tick formatters, tooltip content and formatter) with fixed values.
vi.mock('@/components/ChartContainer', () => ({
  default: ({ children }: { children: ReactNode }) => <div data-testid='chart-container'>{children}</div>,
}))

vi.mock('recharts', () => {
  const Group = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const Nothing = () => null
  const Axis = ({ tickFormatter, testId, sample }: { tickFormatter?: (v: never) => string; testId: string; sample: unknown }) =>
    <span data-testid={testId}>{tickFormatter ? tickFormatter(sample as never) : ''}</span>
  return {
    BarChart: Group, AreaChart: Group, PieChart: Group, Pie: Group,
    Bar: ({ name }: { name: string }) => <span>bar:{name}</span>,
    Area: ({ name }: { name: string }) => <span>area:{name}</span>,
    Cell: Nothing, CartesianGrid: Nothing, Legend: Nothing,
    XAxis: (p: { tickFormatter?: (v: never) => string }) => <Axis {...p} testId='x-tick' sample='2026-11-28' />,
    YAxis: (p: { tickFormatter?: (v: never) => string }) => <Axis {...p} testId='y-tick' sample={2048} />,
    Tooltip: ({ content, formatter }: { content?: ReactElement<Record<string, unknown>>; formatter?: (v: number, n: string) => [string, string] }) => (
      <div data-testid='tooltip'>
        {content
          ? cloneElement(content, { active: true, label: '2026-11-28', payload: [{ name: 'VM', value: 2048, color: 'red' }] })
          : formatter?.(3, 'VM').join(' / ')}
      </div>
    ),
  }
})

const trends = {
  data: {
    daily: [
      { date: '2026-11-27', total: 2, vm: 1, ct: 1, host: 0, verified: 1, unverified: 1, size: 1024 },
      { date: '2026-11-28', total: 3, vm: 3, ct: 0, host: 0, verified: 3, unverified: 0, size: 4096 },
    ],
    typeDistribution: { vm: 4, ct: 2, host: 0 },
    totalBackups: 6,
  },
}

function mockFetch(reply: { ok: boolean; body?: unknown } | Error) {
  const fn = vi.fn(async () => {
    if (reply instanceof Error) throw reply
    return { ok: reply.ok, json: async () => reply.body } as Response
  })
  globalThis.fetch = fn as unknown as typeof fetch
  return fn
}

afterEach(() => cleanup())

describe('BackupTrendsChart', () => {
  it('draws the daily count with the type split, then the size and verification views', async () => {
    const fetchMock = mockFetch({ ok: true, body: trends })
    renderWithProviders(<BackupTrendsChart pbsId='pbs 1' />)

    expect(await screen.findByText('bar:VM')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/pbs/pbs%201/backups/trends?days=30')
    expect(screen.getByText('bar:CT')).toBeInTheDocument()
    // The pie tooltip shows each type's share of every backup.
    expect(screen.getByText('3 (50%) / VM')).toBeInTheDocument()
    // Count tooltip: one line per series with its raw value.
    expect(screen.getByText('VM: 2048')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Size' }))
    expect(screen.getByText(/^area:/)).toBeInTheDocument()
    expect(screen.getByTestId('y-tick')).toHaveTextContent('2 KiB')
    expect(screen.getByText('VM: 2 KiB')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Verification' }))
    expect(screen.getByText('bar:Verified')).toBeInTheDocument()
    expect(screen.getByText('bar:Not verified')).toBeInTheDocument()
    expect(screen.getAllByText('VM: 2048').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: '7d' }))
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/pbs/pbs%201/backups/trends?days=7'))
  })

  it('says there is no data when the trends cannot be loaded', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockFetch(new Error('offline'))
    renderWithProviders(<BackupTrendsChart pbsId='pbs1' />)
    expect(await screen.findByText('No data')).toBeInTheDocument()
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
    cleanup()

    mockFetch({ ok: false })
    renderWithProviders(<BackupTrendsChart pbsId='pbs1' />)
    expect(await screen.findByText('No data')).toBeInTheDocument()
  })

  it('renders nothing without a PBS server', () => {
    const fetchMock = mockFetch({ ok: true, body: trends })
    const { container } = renderWithProviders(<BackupTrendsChart pbsId='' />)
    expect(container).toBeEmptyDOMElement()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
