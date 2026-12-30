import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { RemovePolicyDialog } from './RemovePolicyDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stub(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => ({ ok: status < 400, status, json: async () => body }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function render() {
  const onClose = vi.fn()
  const onRemoved = vi.fn()
  renderWithProviders(<RemovePolicyDialog clusterId="c1" policy="shop/pxc-catalog-ingress" workload="catalog" onClose={onClose} onRemoved={onRemoved} />)
  return { onClose, onRemoved }
}

describe('RemovePolicyDialog', () => {
  it('says what removing changes, then removes the policy and closes', async () => {
    const fetchMock = stub(200, { success: true })
    const { onClose, onRemoved } = render()
    expect(screen.getByText('Remove pxc-catalog-ingress?')).toBeTruthy()
    expect(screen.getByText(/The pods of catalog \(shop\) will no longer be isolated/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove the policy' }))
    await waitFor(() => expect(onRemoved).toHaveBeenCalled())
    expect(onClose).toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/k8s/clusters/c1/traffic/policy?namespace=shop&name=pxc-catalog-ingress', { method: 'DELETE' })
  })

  it('stays open on a refusal, saying why', async () => {
    stub(409, { error: 'foreign_policy' })
    const { onClose, onRemoved } = render()
    fireEvent.click(screen.getByRole('button', { name: 'Remove the policy' }))
    expect(await screen.findByText(/was not created by ProxCenter/)).toBeTruthy()
    expect(onRemoved).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('reads an unknown answer or a lost cluster as unreachable', async () => {
    stub(500, { error: 'boom' })
    render()
    fireEvent.click(screen.getByRole('button', { name: 'Remove the policy' }))
    expect(await screen.findByText('The cluster did not answer.')).toBeTruthy()
    cleanup()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down') }))
    const { onClose } = render()
    fireEvent.click(screen.getByRole('button', { name: 'Remove the policy' }))
    expect(await screen.findByText('The cluster did not answer.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalled()
  })
})
