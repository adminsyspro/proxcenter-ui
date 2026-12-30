import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { ReleaseProxmoxBlock } from './ReleaseProxmoxBlock'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const URL = '/api/v1/k8s/clusters/c1/helm/releases/web/shop/proxmox'
function stub(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => ({ ok: status < 400, status, json: async () => body }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const proxmox = (over: Record<string, unknown> = {}) => ({
  volumes: [
    { claim: 'data-shop-0', size: '8Gi', storage: 'local-zfs', volume: 'vm-9001-disk-1', zone: 'pve1' },
    { claim: 'data-shop-1', size: '16Gi', storage: 'ceph', volume: 'vm-9002-disk-1', zone: 'pve2' },
  ],
  addresses: [{ service: 'shop-lb', ip: '10.0.0.50', ports: '80/TCP, 443/TCP' }],
  csi: 'proxcenter', metallb: 'proxcenter', defaultStorageClass: 'proxmox-local-zfs',
  ...over,
})

describe('ReleaseProxmoxBlock', () => {
  it('renders two volumes and an address, read once', async () => {
    const fetchMock = stub(200, proxmox())
    renderWithProviders(<ReleaseProxmoxBlock clusterId="c1" namespace="web" release="shop" />)
    expect(await screen.findByText('data-shop-0')).toBeTruthy()
    expect(screen.getByText('data-shop-1')).toBeTruthy()
    expect(screen.getByText('vm-9001-disk-1')).toBeTruthy()
    expect(screen.getByText('local-zfs')).toBeTruthy()
    expect(screen.getByText('16Gi')).toBeTruthy()
    expect(screen.getByText('shop-lb')).toBeTruthy()
    expect(screen.getByText('10.0.0.50')).toBeTruthy()
    expect(screen.getByText('80/TCP, 443/TCP')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe(URL)
  })

  it('shows a pending address when the service has no ip yet', async () => {
    stub(200, proxmox({ volumes: [], addresses: [{ service: 'shop-lb', ip: null, ports: '80/TCP' }] }))
    renderWithProviders(<ReleaseProxmoxBlock clusterId="c1" namespace="web" release="shop" />)
    expect(await screen.findByText('Address pending')).toBeTruthy()
    expect(screen.queryByText('Volumes')).toBeNull()
  })

  it('renders nothing for empty answers and for an unreachable cluster', async () => {
    const fetchMock = stub(200, proxmox({ volumes: [], addresses: [] }))
    const { container } = renderWithProviders(<ReleaseProxmoxBlock clusterId="c1" namespace="web" release="shop" />)
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await new Promise(r => setTimeout(r, 20))
    expect(screen.queryByText('Proxmox')).toBeNull()
    cleanup()
    stub(502, { error: 'unreachable' })
    const second = renderWithProviders(<ReleaseProxmoxBlock clusterId="c1" namespace="web" release="shop" />)
    await new Promise(r => setTimeout(r, 20))
    expect(screen.queryByText('Proxmox')).toBeNull()
    expect(container.textContent).toBe('')
    expect(second.container.textContent).toBe('')
  })

  it('reads again when the refresh key changes', async () => {
    const fetchMock = stub(200, proxmox())
    const { rerender } = renderWithProviders(<ReleaseProxmoxBlock clusterId="c1" namespace="web" release="shop" refreshKey={0} />)
    await screen.findByText('data-shop-0')
    rerender(<ReleaseProxmoxBlock clusterId="c1" namespace="web" release="shop" refreshKey={1} />)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })
})
