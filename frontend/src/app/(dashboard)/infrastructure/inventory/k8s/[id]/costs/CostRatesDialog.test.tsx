import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { CostRatesDialog, basisOf } from './CostRatesDialog'
import { CostsView } from './CostsView'
import { formatMoney, parseDecimal, toInput } from './costsUi'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

type Answer = { status?: number; body: unknown }
function stub(routes: (url: string, init?: RequestInit) => Answer) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const a = routes(url, init)
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const RATES = '/api/v1/k8s/clusters/c1/costs/rates'
const field = (name: string) => screen.getByRole('textbox', { name })

describe('CostRatesDialog', () => {
  it('works the prices out from a host, its capacity filled in from Proxmox, and saves them', async () => {
    const fetchMock = stub((url, init) => (init?.method === 'PUT' ? { body: { rates: {} } } : { body: { rates: null, capacity: { hosts: 2, vcpus: 64, ramGib: 512 } } }))
    const onSaved = vi.fn()
    const onClose = vi.fn()
    renderWithProviders(<CostRatesDialog clusterId="c1" onClose={onClose} onSaved={onSaved} />)
    expect(await screen.findByText(/Capacity filled in from the 2 Proxmox hosts/)).toBeTruthy()
    expect((field('vCPUs per host') as HTMLInputElement).value).toBe('64')
    expect(screen.getByText(/Enter the monthly cost/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true)
    fireEvent.change(field('Monthly cost of a host'), { target: { value: '400' } })
    expect(await screen.findByText(/Comes to CPU 0.00574 EUR per vCPU hour/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!
    expect(JSON.parse(put[1]!.body as string)).toEqual({ currency: 'EUR', basis: { serverMonthly: 400, cpuShare: 0.67, vcpus: 64, ramGib: 512 } })
    expect(onClose).toHaveBeenCalled()
  })
  it('takes direct rates in a chosen currency, and resets to OpenCost prices', async () => {
    const fetchMock = stub((_url, init) => (init?.method ? { body: { success: true } } : { body: { rates: { currency: 'CHF', cpu: 0.01, ram: 0.002, storage: 0, updatedBy: 'admin@example.com', updatedAt: '2026-11-29T20:00:00Z' }, capacity: null } }))
    renderWithProviders(<CostRatesDialog clusterId="c1" onClose={vi.fn()} onSaved={vi.fn()} />)
    expect(await screen.findByText(/Last changed by admin@example.com/)).toBeTruthy()
    expect((field('CPU') as HTMLInputElement).value).toBe('0.01')
    fireEvent.change(field('RAM'), { target: { value: '0,003' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'PUT')).toBe(true))
    const put = fetchMock.mock.calls.find(([, i]) => i?.method === 'PUT')!
    expect(JSON.parse(put[1]!.body as string)).toEqual({ currency: 'CHF', cpu: 0.01, ram: 0.003, storage: 0 })
    cleanup()
    stub((_url, init) => (init?.method === 'DELETE' ? { body: { success: true } } : { body: { rates: { currency: 'EUR', cpu: 1, ram: 1, storage: 0 }, capacity: null } }))
    const onSaved = vi.fn()
    renderWithProviders(<CostRatesDialog clusterId="c1" onClose={vi.fn()} onSaved={onSaved} />)
    fireEvent.click(await screen.findByRole('button', { name: "Use OpenCost's prices" }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
  })
  it('shows a save failure', async () => {
    stub((_url, init) => (init?.method === 'PUT' ? { status: 400, body: { error: 'invalid_rates' } } : { body: { rates: { currency: 'EUR', cpu: 1, ram: 1, storage: 0 }, capacity: null } }))
    renderWithProviders(<CostRatesDialog clusterId="c1" onClose={vi.fn()} onSaved={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
    expect(await screen.findByText('The prices could not be saved.')).toBeTruthy()
  })
})

describe('CostsView with ProxCenter prices', () => {
  it('shows the amounts in the currency and opens the prices for k8s.manage', async () => {
    stub(url => (url.startsWith(RATES)
      ? { body: { rates: null, capacity: null } }
      : { body: { window: '7d', aggregate: 'namespace', total: 1.5, pricing: { source: 'proxcenter', currency: 'EUR', cpu: 0.01, ram: 0.002, storage: 0 }, rows: [{ name: 'shop', cpuCost: 1, ramCost: 0.5, pvCost: 0, networkCost: 0, gpuCost: 0, totalCost: 1.5, cpuCoresAvg: 0, ramBytesAvg: 0 }] } }))
    renderWithProviders(<CostsView clusterId="c1" namespace="" canManage />)
    expect(await screen.findByText(/Prices set in ProxCenter: CPU 0.01 EUR/)).toBeTruthy()
    expect(screen.getByText('Total €1.50')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Prices' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Cluster prices')).toBeTruthy()
  })
  it('hides the prices button without k8s.manage', async () => {
    stub(() => ({ body: { window: '7d', aggregate: 'namespace', total: 0, pricing: { source: 'default' }, rows: [] } }))
    renderWithProviders(<CostsView clusterId="c1" namespace="" />)
    await screen.findByText(/GCP us-central1/)
    expect(screen.queryByRole('button', { name: 'Prices' })).toBeNull()
  })
})

describe('number helpers', () => {
  it('reads typed numbers and writes them back', () => {
    expect(parseDecimal('0,003')).toBeCloseTo(0.003, 10)
    expect(parseDecimal(' 1 234.5 ')).toBeCloseTo(1234.5, 10)
    expect(parseDecimal('-.5')).toBeCloseTo(-0.5, 10)
    expect(parseDecimal('.')).toBeNull()
    expect(parseDecimal('')).toBeNull()
    expect(parseDecimal('abc')).toBeNull()
    expect(parseDecimal('1.2.3')).toBeNull()
    expect(toInput(0.00004, 'fr')).toBe('0,00004')
    expect(toInput(12345, 'en')).toBe('12345')
    expect(formatMoney(1.5, 'EUR', 'en')).toBe('€1.50')
    expect(formatMoney(0.0036, 'EUR', 'en')).toBe('€0.0036')
  })
  it('needs a full host to work the prices out', () => {
    expect(basisOf({ serverMonthly: '400', cpuSharePct: '67', vcpus: '64', ramGib: '512', storageMonthly: '', storageGib: '' })).toEqual({ serverMonthly: 400, cpuShare: 0.67, vcpus: 64, ramGib: 512 })
    expect(basisOf({ serverMonthly: '400', cpuSharePct: '67', vcpus: '64', ramGib: '512', storageMonthly: '300', storageGib: '20000' })).toMatchObject({ storageMonthly: 300, storageGib: 20000 })
    expect(basisOf({ serverMonthly: '', cpuSharePct: '67', vcpus: '64', ramGib: '512', storageMonthly: '', storageGib: '' })).toBeNull()
    expect(basisOf({ serverMonthly: '400', cpuSharePct: '120', vcpus: '64', ramGib: '512', storageMonthly: '', storageGib: '' })).toBeNull()
  })
})
