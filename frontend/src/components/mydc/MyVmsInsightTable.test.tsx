import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, within } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import MyVmsInsightTable from './MyVmsInsightTable'
import type { VmInsight } from './myVmsInsights'

const GIB = 1024 ** 3

const vm = (name: string, over: Partial<VmInsight> = {}): VmInsight => ({
  key: name, name, running: true, vcpus: 2, cpuAvg: 10, cpuPeak: 40, ramBytes: 2 * GIB, ramAvg: 50, ramPeak: 60,
  netIn: 0, netOut: 0, netPeak: 0, diskBytes: 10 * GIB, read: 0, write: 0, ioPeak: 0,
  cpuOversized: false, ramOversized: false, ...over,
})

const names = () => screen.getAllByRole('row').slice(1).map(r => within(r).getAllByRole('cell')[0].textContent)

describe('MyVmsInsightTable', () => {
  afterEach(cleanup)

  it('shows the top 5 by peak CPU, then pages the rest', () => {
    const insights = Array.from({ length: 7 }, (_, i) => vm(`vm${i}`, { cpuPeak: i * 10 }))

    renderWithProviders(<MyVmsInsightTable kind="compute" insights={insights} loading={false} periodLabel="30 days" shortPeriod={false} />)

    expect(names()).toEqual(['vm6', 'vm5', 'vm4', 'vm3', 'vm2'])
    expect(screen.getByText('1-5 of 7')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(names()).toEqual(['vm1', 'vm0'])
  })

  it('sorts on the clicked column, then the other way on a second click', () => {
    const insights = [vm('b', { ramPeak: 10 }), vm('a', { ramPeak: 90 }), vm('c', { ramPeak: null })]

    renderWithProviders(<MyVmsInsightTable kind="compute" insights={insights} loading={false} periodLabel="1 h" shortPeriod />)

    fireEvent.click(screen.getByRole('button', { name: 'Peak RAM' }))
    expect(names()).toEqual(['a', 'b', 'c'])
    fireEvent.click(screen.getByRole('button', { name: 'Peak RAM' }))
    expect(names()).toEqual(['b', 'a', 'c'])
    fireEvent.click(screen.getByRole('button', { name: 'VM' }))
    expect(names()).toEqual(['a', 'b', 'c'])
  })

  it('flags what an oversized guest leaves unused and counts those guests', () => {
    const insights = [
      vm('idle', { cpuOversized: true, ramOversized: true }),
      vm('fit'),
      vm('off', { running: false }),
    ]

    renderWithProviders(<MyVmsInsightTable kind="compute" insights={insights} loading={false} periodLabel="1 h" shortPeriod />)

    expect(screen.getByText('1 oversized VM')).toBeInTheDocument()
    expect(screen.getByText(/To judge the sizing/)).toBeInTheDocument()
    const idle = screen.getAllByRole('row').find(r => r.textContent?.includes('idle'))!

    expect(within(idle).getByText('vCPU', { selector: '.MuiChip-label' })).toBeInTheDocument()
    expect(within(idle).getByText('RAM', { selector: '.MuiChip-label' })).toBeInTheDocument()
    expect(screen.getByText('Fits')).toBeInTheDocument()
    expect(screen.getByText('Stopped')).toBeInTheDocument()
  })

  it('sums the traffic of the vDC and ranks the guests by total', () => {
    const insights = [vm('quiet', { netIn: 1024, netOut: 0 }), vm('chatty', { netIn: 2 * GIB, netOut: GIB })]

    renderWithProviders(<MyVmsInsightTable kind="network" insights={insights} loading={false} periodLabel="24 h" shortPeriod />)

    expect(names()).toEqual(['chatty', 'quiet'])
    expect(screen.getByText('Received 2.0 GB')).toBeInTheDocument()
    expect(screen.getByText('Sent 1.0 GB')).toBeInTheDocument()
    expect(screen.queryByText(/To judge the sizing/)).toBeNull()
  })

  it('ranks the guests by disk size and sums what they read and write', () => {
    const insights = [vm('small', { diskBytes: GIB, read: 1024 ** 2 }), vm('big', { diskBytes: 100 * GIB, write: 1024 ** 2 })]

    renderWithProviders(<MyVmsInsightTable kind="storage" insights={insights} loading={false} periodLabel="7 days" shortPeriod={false} />)

    expect(names()).toEqual(['big', 'small'])
    expect(screen.getByText('Allocated 101 GB')).toBeInTheDocument()
    expect(screen.getByText('Read 1.0 MB · Written 1.0 MB')).toBeInTheDocument()
  })

  it('says when no guest has metrics, and shows no table while loading', () => {
    renderWithProviders(<MyVmsInsightTable kind="network" insights={[]} loading={false} periodLabel="1 h" shortPeriod />)
    expect(screen.getByText('No VM with metrics over this period.')).toBeInTheDocument()
    cleanup()
    renderWithProviders(<MyVmsInsightTable kind="network" insights={[vm('a')]} loading periodLabel="1 h" shortPeriod />)
    expect(screen.queryByRole('table')).toBeNull()
  })
})
