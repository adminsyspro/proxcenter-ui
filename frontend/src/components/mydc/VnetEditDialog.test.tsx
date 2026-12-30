import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import VnetEditDialog from './VnetEditDialog'

const { vdcTenant } = vi.hoisted(() => ({ vdcTenant: { value: false } }))
vi.mock('@/hooks/useIsVdcTenant', () => ({ useIsVdcTenant: () => vdcTenant.value }))

const VNET = { pveName: 'v6bc065f', displayName: 'lan', description: '', firewall: true, subnet: null }
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: {} }) }) as Response)
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vdcTenant.value = false
})

async function save() {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(fetchMock).toHaveBeenCalled())
  return JSON.parse(String(fetchMock.mock.calls[0][1].body))
}

describe('VnetEditDialog: the VNet firewall stays the provider\'s (#1539)', () => {
  it('lets the provider switch the firewall off', async () => {
    renderWithProviders(<VnetEditDialog vnet={VNET} vdcId="vdc-1" onClose={() => {}} onSaved={() => {}} />)
    fireEvent.click(screen.getByLabelText('Enable VNet firewall'))

    expect((await save()).firewall).toBe(false)
  })

  it('shows a vDC tenant no switch and sends no firewall value', async () => {
    vdcTenant.value = true
    renderWithProviders(<VnetEditDialog vnet={VNET} vdcId="vdc-1" onClose={() => {}} onSaved={() => {}} />)
    expect(screen.queryByLabelText('Enable VNet firewall')).toBeNull()

    expect(await save()).not.toHaveProperty('firewall')
  })
})
