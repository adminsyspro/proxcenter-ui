import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import type { CostReport, CostRow } from '@/lib/k8s/costs/model'
import { CostsView } from './CostsView'
import { efficiencyColor, filterCostRows, formatAmount, formatRate, readErrorKey, rowIcon } from './costsUi'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const row = (name: string, totalCost: number, extra: Partial<CostRow> = {}): CostRow => ({
  name, cpuCost: totalCost / 2, ramCost: totalCost / 2, pvCost: 0, networkCost: 0, gpuCost: 0, totalCost, cpuCoresAvg: 0, ramBytesAvg: 0, ...extra,
})
const report = (over: Partial<CostReport> = {}): CostReport => ({
  window: '7d', aggregate: 'namespace', total: 10,
  pricing: { source: 'custom', cpu: 0.025, ram: 0.0035, storage: 0.00004, description: 'lab' },
  rows: [row('shop', 6, { totalEfficiency: 0.12, cpuEfficiency: 0.1, ramEfficiency: 0.2 }), row('argocd', 1), row('__idle__', 3, { special: 'idle' })],
  ...over,
})

function stub(answer: (url: string) => { status?: number; body: unknown }) {
  const fetchMock = vi.fn(async (url: string) => {
    const a = answer(url)
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('CostsView', () => {
  it('shows the costs with their share, efficiency, idle capacity and the custom rates', async () => {
    stub(() => ({ body: report() }))
    renderWithProviders(<CostsView clusterId="c1" namespace="" />)
    expect(await screen.findByText('shop')).toBeTruthy()
    expect(screen.getByText('Total 10.00')).toBeTruthy()
    expect(screen.getByText('Idle capacity')).toBeTruthy()
    expect(screen.getByText('60 %')).toBeTruthy()
    expect(screen.getByText('12 %')).toBeTruthy()
    expect(screen.getAllByText('No request').length).toBeGreaterThan(0)
    expect(screen.getByText(/CPU 0.025 per vCPU hour/)).toBeTruthy()
    // Nothing costs in volumes or network here: those columns stay out.
    expect(screen.queryByText('Volumes')).toBeNull()
    expect(screen.queryByText('Network')).toBeNull()
  })
  it('keeps room for the names: a narrow page scrolls the table rather than cutting them', async () => {
    stub(() => ({ body: report() }))
    renderWithProviders(<CostsView clusterId="c1" namespace="" />)
    await screen.findByText('shop')
    const table = screen.getByRole('table')
    const fixed = [...table.querySelectorAll('thead th')].reduce((sum, th) => sum + (parseFloat((th as HTMLElement).style.width || getComputedStyle(th).width) || 0), 0)
    // The name column gets at least 220 px beyond the fixed columns.
    expect(parseFloat(getComputedStyle(table).minWidth)).toBeGreaterThanOrEqual(fixed + 220)
    expect(getComputedStyle(table.parentElement!).overflowX).toBe('auto')
  })
  it('keeps room for the names in the workload view too: the namespace column has a fixed width', async () => {
    stub(url => ({ body: url.includes('controller') ? report({ aggregate: 'controller', rows: [row('web', 4, { kind: 'deployment', namespace: 'shop' })] }) : report() }))
    renderWithProviders(<CostsView clusterId="c1" namespace="" />)
    await screen.findByText('shop')
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Group by' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Workload' }))
    await screen.findByText('web')
    const table = screen.getByRole('table')
    // The name column alone is left to the table (auto): it takes the rest.
    const widths = [...table.querySelectorAll('thead th')].map(th => getComputedStyle(th).width).filter(w => w && w !== 'auto')
    expect(widths.length).toBeGreaterThan(5)
    // Every sized column is in pixels: a percentage would read as pixels in the sum below.
    expect(widths.filter(w => !w.endsWith('px')), JSON.stringify(widths)).toEqual([])
    const fixed = widths.reduce((sum, w) => sum + parseFloat(w), 0)
    expect(parseFloat(getComputedStyle(table).minWidth)).toBeGreaterThanOrEqual(fixed + 220)
  })
  it('shows the volume and network columns when something costs there', async () => {
    stub(() => ({ body: report({ rows: [row('shop', 6, { pvCost: 1, networkCost: 0.5 })] }) }))
    renderWithProviders(<CostsView clusterId="c1" namespace="" />)
    expect(await screen.findByText('Volumes')).toBeTruthy()
    expect(screen.getByText('Network')).toBeTruthy()
  })
  it('warns about OpenCost default prices, in dollars', async () => {
    stub(() => ({ body: report({ pricing: { source: 'default' } }) }))
    renderWithProviders(<CostsView clusterId="c1" namespace="" />)
    expect(await screen.findByText(/GCP us-central1 public list prices/)).toBeTruthy()
    expect(screen.getByText('Total $10.00')).toBeTruthy()
  })
  it('asks again for another period and grouping, filters by search', async () => {
    const fetchMock = stub(url => ({ body: url.includes('controller') ? report({ aggregate: 'controller', rows: [row('web', 4, { kind: 'deployment', namespace: 'shop' })] }) : report() }))
    renderWithProviders(<CostsView clusterId="c1" namespace="" />)
    await screen.findByText('shop')
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Group by' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Workload' }))
    expect(await screen.findByText('web')).toBeTruthy()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/k8s/clusters/c1/costs?window=7d&aggregate=controller', expect.anything())
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Period' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Last 30 days' }))
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/k8s/clusters/c1/costs?window=30d&aggregate=controller', expect.anything()))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search a name' }), { target: { value: 'zzz' } })
    expect(screen.queryByText('web')).toBeNull()
  })
  it('shows a read error and the empty state', async () => {
    stub(() => ({ status: 403, body: { error: 'forbidden' } }))
    renderWithProviders(<CostsView clusterId="c1" namespace="" />)
    expect(await screen.findByText(/may not reach OpenCost/)).toBeTruthy()
    cleanup()
    stub(() => ({ body: report({ rows: [], total: 0 }) }))
    renderWithProviders(<CostsView clusterId="c1" namespace="" />)
    expect(await screen.findByText('No cost over this period yet.')).toBeTruthy()
  })
})

describe('costsUi', () => {
  it('formats amounts and rates', () => {
    expect(formatAmount(1234.5, true, 'en')).toBe('$1,234.50')
    expect(formatAmount(0.5, false, 'en')).toBe('0.50')
    expect(formatAmount(0.0036, false, 'fr')).toBe('0,0036')
    expect(formatAmount(0, false, 'en')).toBe('0.00')
    expect(formatRate(undefined)).toBe('?')
    expect(formatRate(0.00004, 'fr')).toBe('0,00004')
  })
  it('colours efficiency, picks icons and filters by namespace', () => {
    expect(efficiencyColor(0.1)).toBe('warning')
    expect(efficiencyColor(0.5)).toBe('default')
    expect(efficiencyColor(0.9)).toBe('success')
    expect(rowIcon(row('x', 1, { special: 'idle' }), 'namespace').remix).toBe('ri-hourglass-line')
    expect(rowIcon(row('x', 1, { special: 'unmounted' }), 'namespace').remix).toBe('ri-question-line')
    expect(rowIcon(row('x', 1), 'node').kind).toBe('node')
    expect(rowIcon(row('x', 1, { kind: 'StatefulSet' }), 'controller').kind).toBe('statefulset')
    const rows = [row('shop', 1), row('__idle__', 1, { special: 'idle' }), row('web', 1, { namespace: 'shop' })]
    expect(filterCostRows(rows, 'shop', 'namespace', '').map(r => r.name)).toEqual(['shop'])
    expect(filterCostRows(rows, 'shop', 'controller', '').map(r => r.name)).toEqual(['web'])
    expect(filterCostRows(rows, 'shop', 'node', '')).toHaveLength(3)
    expect(readErrorKey('weird')).toBe('unreachable')
  })
})
