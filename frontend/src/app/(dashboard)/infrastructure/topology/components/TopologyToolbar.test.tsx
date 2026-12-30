import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'

import { renderWithProviders } from '@/__tests__/setup/renderWithProviders'

const { fitView, getNodes, getNodesBounds, toPng } = vi.hoisted(() => ({ fitView: vi.fn(), getNodes: vi.fn(), getNodesBounds: vi.fn(), toPng: vi.fn() }))

vi.mock('@xyflow/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  useReactFlow: () => ({ fitView, getNodes, getNodesBounds }),
}))
vi.mock('html-to-image', () => ({ toPng }))

import TopologyToolbar from './TopologyToolbar'
import type { TopologyFilters } from '../types'

const filters = { viewMode: 'infra' } as TopologyFilters

describe('TopologyToolbar', () => {
  beforeEach(() => {
    toPng.mockReset().mockResolvedValue('data:image/png;base64,AA==')
    fitView.mockReset()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    const viewport = document.createElement('div')
    viewport.className = 'react-flow__viewport'
    document.body.append(viewport)
  })

  afterEach(() => {
    document.querySelector('.react-flow__viewport')?.remove()
    vi.restoreAllMocks()
  })

  it('exports the graph at full size, 80 px from every edge, from the measured size of its nodes', async () => {
    // A node as the page gives it: its size is only known to the canvas that measured it.
    getNodes.mockReturnValue([{ id: 'a', position: { x: 100, y: 50 }, data: {} }])
    getNodesBounds.mockReturnValue({ x: 100, y: 50, width: 1000, height: 400 })
    renderWithProviders(<TopologyToolbar filters={filters} onChange={vi.fn()} connections={[]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Export PNG' }))
    await waitFor(() => expect(toPng).toHaveBeenCalled())
    expect(toPng.mock.calls[0][1]).toMatchObject({ width: 1160, height: 560, style: { transform: 'translate(-20px, 30px) scale(1)' } })
  })

  it('fits the graph with the same margin at any size of the window', () => {
    renderWithProviders(<TopologyToolbar filters={filters} onChange={vi.fn()} connections={[]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Fit view' }))
    expect(fitView).toHaveBeenCalledWith({ padding: '8.33%', duration: 300 })
  })
})
