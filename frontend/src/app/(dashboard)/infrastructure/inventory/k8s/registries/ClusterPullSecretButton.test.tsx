import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import ClusterPullSecretButton from './ClusterPullSecretButton'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const registry: RegistryPublic = {
  id: 'g1', name: 'Harbor Lab', kind: 'harbor', apiUrl: 'https://h.lab', registryHost: 'h.lab', namespace: null, username: 'robot',
  hasSecret: true, hasCa: false, insecureSkipTlsVerify: false, lastCheckAt: null, lastCheckOk: true, lastCheckError: null, createdAt: '',
}

describe('ClusterPullSecretButton', () => {
  it('reads the registries only when pressed, then opens the dialog on this cluster and its namespace', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/v1/k8s/registries') return { ok: true, status: 200, json: async () => ({ registries: [registry] }) }
      if (url.includes('kind=namespace')) return { ok: true, status: 200, json: async () => ({ items: [{ name: 'default' }, { name: 'shop' }] }) }
      return { ok: false, status: 404, json: async () => ({}) }
    })
    vi.stubGlobal('fetch', fetchMock)
    renderWithProviders(<ClusterPullSecretButton cluster={{ id: 'c1', name: 'lab-k3s' }} namespace='shop' />)
    expect(fetchMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Image pull secret' }))
    expect(await screen.findByText('Image pull secret in lab-k3s')).toBeTruthy()
    expect(await screen.findByText(/Writes the secret harbor-lab-pull into the namespace shop of lab-k3s/)).toBeTruthy()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/k8s/registries')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Image pull secret in lab-k3s')).toBeNull()
  })

  it('opens on an unread registry list with the hint where to add one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502, json: async () => ({}) })))
    renderWithProviders(<ClusterPullSecretButton cluster={{ id: 'c1', name: 'lab-k3s' }} namespace='' />)
    fireEvent.click(screen.getByRole('button', { name: 'Image pull secret' }))
    expect(await screen.findByText(/No registry has credentials/)).toBeTruthy()
  })
})
