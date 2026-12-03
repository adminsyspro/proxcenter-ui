import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { TopPodsCard } from './TopPodsCard'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('TopPodsCard', () => {
  it('lists the hungriest pods and opens one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ cpu: [{ namespace: 'shop', pod: 'busy', value: 1.5 }], memory: [{ namespace: 'shop', pod: 'fat', value: 2 ** 30 }] }) })))
    const onOpen = vi.fn()
    renderWithProviders(<TopPodsCard clusterId="c1" onOpen={onOpen} />)
    // Cores the Kubernetes way, as in the Metrics tab.
    expect(await screen.findByText('1.5')).toBeTruthy()
    expect(screen.getByText('1.0 GiB')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /busy/ }))
    expect(onOpen).toHaveBeenCalledWith('pod', expect.objectContaining({ name: 'busy', namespace: 'shop' }))
  })

  it('drops the old list when a refresh fails', async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ cpu: [{ namespace: 'shop', pod: 'busy', value: 0.25 }], memory: [] }) }))
    vi.stubGlobal('fetch', f)
    const { rerender } = renderWithProviders(<TopPodsCard clusterId="c1" onOpen={vi.fn()} refreshTick={0} />)
    expect(await screen.findByText('250m')).toBeTruthy()
    f.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ cpu: [], memory: [], error: 'timeout' }) }))
    rerender(<TopPodsCard clusterId="c1" onOpen={vi.fn()} refreshTick={1} />)
    expect(await screen.findByText('Prometheus did not answer in time.')).toBeTruthy()
    expect(screen.queryByText('busy')).toBeNull()
  })

  it('stays out of the way without Prometheus', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ cpu: [], memory: [], error: 'no_prometheus' }) })))
    const { container } = renderWithProviders(<TopPodsCard clusterId="c1" onOpen={vi.fn()} />)
    await new Promise(r => setTimeout(r, 50))
    expect(container.textContent).not.toContain('busy')
  })
})
