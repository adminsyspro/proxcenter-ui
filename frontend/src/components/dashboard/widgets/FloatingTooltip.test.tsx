import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import FloatingTooltip from './FloatingTooltip'

function Content({ active, label }: { active?: boolean; label?: string }) {
  return active ? <span>{`point ${label}`}</span> : null
}

const box = (left: number, top: number, width = 120, height = 60) => ({
  left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}),
}) as DOMRect

const floating = () => document.body.querySelector<HTMLElement>('[data-floating-tooltip]')

describe('FloatingTooltip', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('draws the content in a fixed layer on the page at the place Recharts gave it', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(box(300, 420))
    const { container } = render(<FloatingTooltip active label='07:48'><Content /></FloatingTooltip>)

    const layer = floating()

    expect(layer?.textContent).toBe('point 07:48')
    expect(layer?.style.display).toBe('block')
    expect(layer?.style.position).toBe('fixed')
    expect(layer?.style.left).toBe('300px')
    expect(layer?.style.top).toBe('420px')
    // The copy left in the chart keeps its size for Recharts but is not seen.
    expect(container.firstElementChild?.getAttribute('style')).toContain('visibility: hidden')
  })

  it('draws nothing while the tooltip is inactive', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(box(0, 0, 0, 0))
    render(<FloatingTooltip active={false}><Content /></FloatingTooltip>)

    expect(floating()?.style.display).toBe('none')
    expect(floating()?.textContent).toBe('')
  })

  it('follows its chart when the page scrolls under a still pointer', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(box(300, 420))
    const { unmount } = render(<FloatingTooltip active label='a'><Content /></FloatingTooltip>)

    rect.mockReturnValue(box(300, 220))
    act(() => { window.dispatchEvent(new Event('scroll')) })
    expect(floating()?.style.top).toBe('220px')

    unmount()
    expect(floating()).toBeNull()
  })
})
