import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, fireEvent } from '@/__tests__/setup/renderWithProviders'

import TenantsTab from './TenantsTab'

const PROVIDER = {
  id: 'default', slug: 'default', name: 'Provider', description: null, enabled: 1,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', operatingModel: 'iaas',
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function addMember(answer: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return { ok: true, status: 200, json: async () => ({ success: true, data: answer }) }
    const data = url === '/api/v1/tenants' ? [PROVIDER] : url === '/api/v1/users' ? [{ id: 'u1', name: 'Alice', email: 'alice@x.test' }] : []
    return { ok: true, status: 200, json: async () => ({ data }) }
  }))
  renderWithProviders(<TenantsTab />)
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  const picker = await screen.findByLabelText('Add user')
  fireEvent.mouseDown(picker)
  fireEvent.click(await screen.findByText('Alice'))
  fireEvent.click(screen.getByRole('button', { name: 'Add' }))
}

describe('TenantsTab: a member who joins the provider tenant', () => {
  it('tells the administrator that a new password is due', async () => {
    await addMember({ credentials_reset: true, password_required: true })
    expect(await screen.findByText(/alice@x\.test is now a provider account.*Set a new password/)).toBeTruthy()
  })
})
