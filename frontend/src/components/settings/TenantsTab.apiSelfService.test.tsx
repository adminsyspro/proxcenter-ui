import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, waitFor, within, fireEvent } from '@/__tests__/setup/renderWithProviders'
import en from '@/messages/en.json'

import TenantsTab from './TenantsTab'

const label = (en as any).tenants.apiSelfService
const TENANT = {
  id: 't1', slug: 'acme', name: 'Acme Corp', description: null, enabled: 1, apiSelfService: false,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', operatingModel: 'iaas',
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('TenantsTab: API self-service of a customer tenant (#1404)', () => {
  it('lets the provider open it, and sends it on save', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      const data = url === '/api/v1/tenants' ? [TENANT] : []
      return { ok: true, status: 200, json: async () => ({ data }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    renderWithProviders(<TenantsTab />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))

    const toggle = await screen.findByRole('switch', { name: new RegExp(label) })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: (en as any).common.update }))

    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([u, i]) => u === '/api/v1/tenants/t1' && (i as RequestInit)?.method === 'PUT')
      expect(JSON.parse((put![1] as RequestInit).body as string)).toMatchObject({ apiSelfService: true })
    })
  })
})

describe('TenantsTab: built-in image catalogue of a customer tenant', () => {
  const catalogLabel = (en as any).tenants.builtInCatalog

  it('shows it on by default, lets the provider turn it off, and sends it on save', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      const data = url === '/api/v1/tenants' ? [TENANT] : []
      return { ok: true, status: 200, json: async () => ({ data }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    renderWithProviders(<TenantsTab />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))

    const toggle = await screen.findByRole('switch', { name: new RegExp(catalogLabel) })
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: (en as any).common.update }))

    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([u, i]) => u === '/api/v1/tenants/t1' && (i as RequestInit)?.method === 'PUT')
      expect(JSON.parse((put![1] as RequestInit).body as string)).toMatchObject({ builtInCatalog: false })
    })
  })

  it('reflects a tenant the catalogue is already off for', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200, json: async () => ({ data: url === '/api/v1/tenants' ? [{ ...TENANT, builtInCatalog: false }] : [] }),
    })))
    renderWithProviders(<TenantsTab />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    expect(await screen.findByRole('switch', { name: new RegExp(catalogLabel) })).not.toBeChecked()
  })
})

describe('TenantsTab: a tenant that still has VDI pools', () => {
  it('says which pools hold it, asks again when they change, and deletes it with them once they are given up', async () => {
    const [p1, p2] = [{ id: 'p1', name: 'Accounting', desktops: 2, domain: false }, { id: 'p2', name: 'Sales', desktops: 1, domain: false }]
    const deletions: string[] = []
    const refusal = (...pools: { name: string }[]) => ({ ok: false, status: 409, json: async () => ({ error: 'raw', code: 'TENANT_HAS_VDI_POOLS', pools: pools.map(p => p.name), vdiPools: pools }) })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== 'DELETE') return { ok: true, status: 200, json: async () => ({ data: url === '/api/v1/tenants' ? [TENANT] : [] }) }
      deletions.push(url)
      return [refusal(p1), refusal(p1, p2)][deletions.length - 1] ?? { ok: true, status: 200, json: async () => ({ success: true }) }
    }))
    renderWithProviders(<TenantsTab />)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    const dialog = within(await screen.findByRole('dialog'))
    const del = () => dialog.getByRole('button', { name: 'Delete' })
    const accept = () => dialog.getByRole('checkbox', { name: /Delete anyway/ })
    expect(await dialog.findByText(/VDI pools: Accounting\./)).toBeInTheDocument()
    expect(dialog.getByText('1 VDI pool, 2 desktops')).toBeInTheDocument()
    expect(dialog.queryByText(/Active Directory/)).toBeNull()
    expect(del()).toBeDisabled()
    fireEvent.click(accept())
    fireEvent.click(del())
    expect(await dialog.findByText('2 VDI pools, 3 desktops')).toBeInTheDocument()
    expect(accept()).not.toBeChecked()
    expect(del()).toBeDisabled()
    fireEvent.click(accept())
    fireEvent.click(del())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(deletions.map(u => new URL(u, 'http://x').searchParams.get('abandonVdiPools'))).toEqual([null, 'p1', 'p1,p2'])
  })
})
