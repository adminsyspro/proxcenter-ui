import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { FleetSearch } from './FleetSearch'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stub(objects: unknown[], more = false, incomplete: string[] = []) {
  const f = vi.fn(async (_url: string) => ({ ok: true, status: 200, json: async () => ({ objects, more, incomplete }) }))
  vi.stubGlobal('fetch', f)
  return f
}

describe('FleetSearch', () => {
  it('waits for 2 characters, then finds and opens an object of any cluster', async () => {
    const f = stub([{ clusterId: 'c1', clusterName: 'lab', kind: 'pod', namespace: 'shop', name: 'web-1', uid: 'u1', status: 'Running' }])
    const onOpen = vi.fn()
    renderWithProviders(<FleetSearch onOpen={onOpen} />)
    const input = screen.getByRole('textbox', { name: 'Search all clusters' })
    fireEvent.change(input, { target: { value: 'w' } })
    await new Promise(r => setTimeout(r, 400))
    expect(f).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'web' } })
    const hit = await screen.findByRole('button', { name: /web-1/ })
    expect(String(f.mock.calls[0][0])).toBe('/api/v1/k8s/fleet/search?q=web&limit=100')
    fireEvent.click(hit)
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ clusterId: 'c1', name: 'web-1' }))
  })

  it('says when nothing matches and when there is more', async () => {
    stub([])
    renderWithProviders(<FleetSearch onOpen={vi.fn()} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search all clusters' }), { target: { value: 'zzz' } })
    expect(await screen.findByText('Nothing found')).toBeTruthy()
    cleanup()
    stub([{ clusterId: 'c1', clusterName: 'lab', kind: 'pod', name: 'a1', uid: '1' }], true)
    renderWithProviders(<FleetSearch onOpen={vi.fn()} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search all clusters' }), { target: { value: 'a1' } })
    expect(await screen.findByText(/refine the search/)).toBeTruthy()
  })

  it('pages the results by 10', async () => {
    stub(Array.from({ length: 15 }, (_, i) => ({ clusterId: 'c1', clusterName: 'lab', kind: 'pod', name: `pod-${i}`, uid: String(i) })))
    renderWithProviders(<FleetSearch onOpen={vi.fn()} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search all clusters' }), { target: { value: 'pod' } })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^pod-/ })).toHaveLength(10))
  })

  it("names each result's kind in the singular and says which clusters could not be read in full", async () => {
    stub([{ clusterId: 'c1', clusterName: 'lab', kind: 'deployment', namespace: 'shop', name: 'web', uid: 'u1', status: '' }], false, ['prod'])
    renderWithProviders(<FleetSearch onOpen={vi.fn()} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search all clusters' }), { target: { value: 'web' } })
    expect(await screen.findByText('shop · Deployment')).toBeTruthy()
    expect(screen.queryByText(/Deployments/)).toBeNull()
    expect(screen.getByText(/could not be read in full.*prod/)).toBeTruthy()
  })
})

