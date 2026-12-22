import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { MiniMap, ReactFlow, ReactFlowProvider, useReactFlow, type ReactFlowInstance } from '@xyflow/react'

import { flowTheme, moveDuration } from './canvas'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const sized = (width: number, height: number) => {
  const el = document.createElement('div')
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ width, height } as DOMRect)
  return el
}

describe('flowTheme', () => {
  it.each(['light', 'dark'] as const)('puts the %s theme of the app on the canvas, whatever the system prefers', mode => {
    const { container } = render(<ReactFlow nodes={[]} edges={[]} {...flowTheme(mode)} />)
    const flow = container.querySelector<HTMLElement>('.react-flow')!
    expect(flow.classList.contains(mode)).toBe(true)
    expect(flow.style.getPropertyValue('--xy-background-color')).toBe('transparent')
  })
})

describe('moveDuration', () => {
  it('animates a move on a canvas that has a size', () => {
    expect(moveDuration(sized(800, 600), 300)).toBe(300)
  })

  it('does not animate on a hidden or missing canvas', () => {
    expect(moveDuration(sized(0, 0), 300)).toBe(0)
    expect(moveDuration(null, 300)).toBe(0)
  })

  it('keeps a canvas with a mini-map alive when the view moves while it has no size', async () => {
    let flow: ReactFlowInstance | undefined
    const Grab = () => { flow = useReactFlow(); return null }
    const { container } = render(
      <ReactFlowProvider>
        <ReactFlow nodes={[{ id: 'a', position: { x: 0, y: 0 }, data: {}, width: 100, height: 50 }]}><MiniMap /><Grab /></ReactFlow>
      </ReactFlowProvider>,
    )
    await act(async () => { await flow!.setViewport({ x: 10, y: 20, zoom: 0.5 }, { duration: moveDuration(container, 300) }) })
    expect(flow!.getViewport()).toEqual({ x: 10, y: 20, zoom: 0.5 })
    expect(container.querySelector('.react-flow__minimap')).not.toBeNull()
  })
})
