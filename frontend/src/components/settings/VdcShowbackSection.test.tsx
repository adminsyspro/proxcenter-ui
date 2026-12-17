/**
 * vDC settings, Showback section (roadmap#286): the month report, its export
 * links and the price grid.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, within } from '@testing-library/react'

import { renderWithProviders, screen, userEvent, waitFor } from '@/__tests__/setup/renderWithProviders'

import VdcShowbackSection, { fromForm, parseRate, recentMonths } from './VdcShowbackSection'

const SETTINGS = {
  currency: 'CAD',
  providerName: 'STI',
  rates: { vcpuHour: 0.01, ramGibHour: null, storageGibMonth: 0.1, vmHour: null },
  storageRates: [{ storageId: 'ceph-ssd', gibMonth: 0.3 }],
  vdcRates: [{ vdcId: 'vdc-a', vcpuHour: 0.02, ramGibHour: null, storageGibMonth: null, vmHour: null }],
}
const vdc = (i: number) => ({
  vdcId: `vdc-${i}`, vdcName: `Lab ${String(i).padStart(2, '0')}`, cost: 100 - i,
  lines: [{ sku: 'vcpu', storageId: null, quantity: 10, cost: 60 - i }, { sku: 'storage', storageId: null, quantity: 2, cost: 40 }],
})
const REPORT = {
  currency: 'CAD', total: 1234.5, unpriced: ['ram', 'vm'],
  tenants: [{ tenantId: 't-uni', tenantName: 'University', cost: 1234.5, vdcs: Array.from({ length: 12 }, (_, i) => vdc(i)) }],
}

let puts: any[] = []
let reportUrls: string[] = []
let failMonth = ''
let vdcRates: any[] | null = null
let storages = ['ceph-ssd', 'local']

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  puts = []
  reportUrls = []
  failMonth = ''
  vdcRates = null
  storages = ['ceph-ssd', 'local']
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('/api/v1/admin/showback/settings') && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body))
      puts.push(body)
      return json({ data: body })
    }
    if (url.startsWith('/api/v1/admin/showback/settings')) {
      return json({ data: { settings: vdcRates ? { ...SETTINGS, vdcRates } : SETTINGS, vdcs: [{ id: 'vdc-a', name: 'Physics', tenantName: 'University' }, { id: 'vdc-b', name: 'Ops', tenantName: '' }], storages } })
    }
    if (url.startsWith('/api/v1/admin/showback?')) {
      reportUrls.push(url)
      if (failMonth && url.includes(`month=${failMonth}`)) return json({ error: 'history unavailable' }, 500)
      return json({ data: REPORT })
    }
    return json({ error: 'unexpected' }, 404)
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('VdcShowbackSection report', () => {
  it('lists the vDC costs of the month, paginated, with the total and what has no price', async () => {
    renderWithProviders(<VdcShowbackSection />)

    expect(await screen.findByText('Lab 00')).toBeInTheDocument()
    expect(screen.getAllByText('University').length).toBeGreaterThan(0)
    expect(screen.getByText(/No price for RAM, Guests/)).toBeInTheDocument()
    expect(screen.getByText('CA$1,234.50')).toBeInTheDocument()
    // No price for RAM and guests: a dash in their columns, not a zero.
    const row = screen.getByText('Lab 00').closest('tr') as HTMLElement
    expect(within(row).getAllByText('-')).toHaveLength(2)
    expect(within(row).getByText('CA$60.00')).toBeInTheDocument()
    expect(screen.queryByText('Lab 10')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(screen.getByText('Lab 10')).toBeInTheDocument()
  })

  it('links the FOCUS and CSV exports of the chosen month, and reloads on a month change', async () => {
    renderWithProviders(<VdcShowbackSection />)
    const months = recentMonths()
    await screen.findByText('Lab 00')

    expect(screen.getByRole('link', { name: /Export FOCUS/ })).toHaveAttribute('href', `/api/v1/admin/showback/export?month=${months[0]}&format=focus`)
    expect(screen.getByRole('link', { name: /Export CSV/ })).toHaveAttribute('href', `/api/v1/admin/showback/export?month=${months[0]}&format=csv`)

    await userEvent.click(screen.getByRole('combobox', { name: 'Month' }))
    await userEvent.click(await screen.findByRole('option', { name: months[1] }))
    await waitFor(() => expect(reportUrls.at(-1)).toBe(`/api/v1/admin/showback?month=${months[1]}`))
    expect(screen.getByRole('link', { name: /Export CSV/ })).toHaveAttribute('href', `/api/v1/admin/showback/export?month=${months[1]}&format=csv`)
  })
})

describe('VdcShowbackSection month change', () => {
  it('shows no figures of another month when the chosen one fails to load', async () => {
    renderWithProviders(<VdcShowbackSection />)
    await screen.findByText('Lab 00')
    const months = recentMonths()
    failMonth = months[1]

    await userEvent.click(screen.getByRole('combobox', { name: 'Month' }))
    await userEvent.click(await screen.findByRole('option', { name: months[1] }))

    expect(await screen.findByText('history unavailable')).toBeInTheDocument()
    expect(screen.queryByText('Lab 00')).not.toBeInTheDocument()
  })
})

describe('VdcShowbackSection storage prices', () => {
  it('offers no storage price when no storage is measured apart', async () => {
    storages = []
    renderWithProviders(<VdcShowbackSection />)

    expect(await screen.findByRole('button', { name: 'Add a storage price' })).toBeDisabled()
    expect(screen.getByText(/whether it is the vDC's primary storage or a storage policy's/)).toBeInTheDocument()
  })
})

describe('VdcShowbackSection vDC price pages', () => {
  const rate = (i: number) => ({ vdcId: `vdc-${i}`, vcpuHour: i, ramGibHour: null, storageGibMonth: null, vmHour: null })
  const shown = () => screen.getAllByRole('combobox', { name: 'vDC' }).length

  it('falls back to the last page that has rows when the only row of a page is deleted', async () => {
    vdcRates = Array.from({ length: 11 }, (_, i) => rate(i + 1))
    renderWithProviders(<VdcShowbackSection />)
    await screen.findAllByRole('combobox', { name: 'vDC' })
    expect(shown()).toBe(10)

    // The last pagination of the page is the grid's (the report has its own).
    await userEvent.click(screen.getAllByRole('button', { name: /next page/i }).at(-1)!)
    expect(shown()).toBe(1)
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!)

    expect(shown()).toBe(10)
  })

  it('shows the row just added, on its own page', async () => {
    vdcRates = Array.from({ length: 10 }, (_, i) => rate(i + 1))
    renderWithProviders(<VdcShowbackSection />)
    await screen.findAllByRole('combobox', { name: 'vDC' })

    await userEvent.click(screen.getByRole('button', { name: 'Add a vDC price' }))

    expect(shown()).toBe(1)
    expect(screen.getAllByRole('button', { name: /previous page/i }).at(-1)).toBeEnabled()
  })
})

describe('VdcShowbackSection price grid', () => {
  it('shows the stored grid, saves a change and reloads the report', async () => {
    renderWithProviders(<VdcShowbackSection />)
    const ram = await screen.findAllByRole('textbox', { name: 'GiB RAM / hour' })

    expect(screen.getByRole('combobox', { name: 'Currency' })).toHaveTextContent(/^CAD - /)
    expect(screen.getAllByRole('textbox', { name: 'vCPU / hour' }).map(i => (i as HTMLInputElement).value)).toEqual(['0.01', '0.02'])
    await userEvent.type(ram[0], '0,005')
    await userEvent.click(screen.getByRole('combobox', { name: 'Currency' }))
    await userEvent.click(await screen.findByRole('option', { name: /^USD - / }))
    const before = reportUrls.length
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toMatchObject({
      currency: 'USD', providerName: 'STI',
      rates: { vcpuHour: 0.01, ramGibHour: 0.005, storageGibMonth: 0.1, vmHour: null },
      storageRates: [{ storageId: 'ceph-ssd', gibMonth: 0.3 }],
      vdcRates: [{ vdcId: 'vdc-a', vcpuHour: 0.02, ramGibHour: null, storageGibMonth: null, vmHour: null }],
    })
    expect(await screen.findByText('Price grid saved.')).toBeInTheDocument()
    await waitFor(() => expect(reportUrls.length).toBe(before + 1))
  })

  it('blocks the save on a bad value, and adds and removes storage and vDC prices', async () => {
    renderWithProviders(<VdcShowbackSection />)
    const vcpu = (await screen.findAllByRole('textbox', { name: 'vCPU / hour' }))[0]
    const save = screen.getByRole('button', { name: 'Save' })

    await userEvent.clear(vcpu)
    await userEvent.type(vcpu, '-1')
    expect(save).toBeDisabled()
    await userEvent.clear(vcpu)

    await userEvent.click(screen.getByRole('button', { name: 'Add a vDC price' }))
    const selects = screen.getAllByRole('combobox', { name: 'vDC' })
    await userEvent.click(selects[1])
    await userEvent.click(await screen.findByRole('option', { name: 'Ops' }))
    await userEvent.click(screen.getByRole('button', { name: 'Add a storage price' }))
    const storageSelects = screen.getAllByRole('combobox', { name: 'Storage' })
    await userEvent.click(storageSelects[1])
    await userEvent.click(within(await screen.findByRole('listbox')).getByRole('option', { name: 'local' }))
    expect(save).toBeDisabled()
    await userEvent.type(screen.getAllByRole('textbox', { name: 'GiB disk / month' }).at(-3)!, '0.05')
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])
    await waitFor(() => expect(save).toBeEnabled())
    await userEvent.click(save)

    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0].rates.vcpuHour).toBeNull()
    expect(puts[0].storageRates).toEqual([{ storageId: 'local', gibMonth: 0.05 }])
    expect(puts[0].vdcRates.map((r: any) => r.vdcId)).toEqual(['vdc-a', 'vdc-b'])
  })
})

describe('VdcShowbackSection helpers', () => {
  it('reads a typed price, a comma decimal included', () => {
    expect(parseRate('')).toBeNull()
    expect(parseRate('0,25')).toBe(0.25)
    expect(parseRate('0')).toBe(0)
    expect(parseRate('-1')).toBeUndefined()
    expect(parseRate('abc')).toBeUndefined()
  })

  it('lists 13 months, newest first', () => {
    expect(recentMonths(new Date('2026-01-15T00:00:00Z'))).toHaveLength(13)
    expect(recentMonths(new Date('2026-01-15T00:00:00Z')).slice(0, 2)).toEqual(['2026-01', '2025-12'])
  })

  it('refuses a form with a bad currency or issuer', () => {
    const form = { currency: 'CAD', providerName: 'STI', rates: { vcpuHour: '', ramGibHour: '', storageGibMonth: '', vmHour: '' }, storageRates: [], vdcRates: [] }
    expect(fromForm(form)).not.toBeNull()
    expect(fromForm({ ...form, currency: 'CA' })).toBeNull()
    expect(fromForm({ ...form, currency: 'XYZ' })).toBeNull()
    expect(fromForm({ ...form, providerName: '  ' })).toBeNull()
  })
})
