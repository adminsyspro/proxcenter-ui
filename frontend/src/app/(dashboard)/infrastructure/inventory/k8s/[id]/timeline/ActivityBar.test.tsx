import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { ActivityBar } from './ActivityBar'

afterEach(() => cleanup())

/** jsdom has no pressed pointer to capture and throws, where a browser has the one that just went down. */
function capturePointer(bar: HTMLElement) {
  const capture = vi.fn()
  bar.setPointerCapture = capture
  return capture
}

describe('ActivityBar', () => {
  it('keeps the slots from where the drag starts to where the button is released', () => {
    const onPick = vi.fn()
    renderWithProviders(<ActivityBar slots={Array.from({ length: 10 }, () => ({ total: 1, problems: 0 }))} since={0} bucketMs={60_000} picked={null} onPick={onPick} format={ms => String(ms)} />)
    const bar = screen.getByTestId('activity-bar')
    const capture = capturePointer(bar)
    bar.getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 48, right: 100, bottom: 48, x: 0, y: 0, toJSON: () => ({}) })
    fireEvent.pointerDown(bar, { pointerId: 7, button: 0, pointerType: 'mouse', clientX: 25 })
    expect(capture).toHaveBeenCalledWith(7)
    fireEvent.pointerMove(bar, { pointerType: 'mouse', clientX: 60 })
    // Released further than the last move the bar has drawn.
    fireEvent.pointerUp(bar, { pointerType: 'mouse', clientX: 99 })
    expect(onPick).toHaveBeenCalledWith([2, 9])
  })

  it('lets a finger or a pen pick a span too', () => {
    const onPick = vi.fn()
    renderWithProviders(<ActivityBar slots={Array.from({ length: 10 }, () => ({ total: 1, problems: 0 }))} since={0} bucketMs={60_000} picked={null} onPick={onPick} format={ms => String(ms)} />)
    const bar = screen.getByTestId('activity-bar')
    const capture = capturePointer(bar)
    bar.getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 48, right: 100, bottom: 48, x: 0, y: 0, toJSON: () => ({}) })
    fireEvent.pointerDown(bar, { pointerId: 7, button: 0, pointerType: 'touch', clientX: 5 })
    expect(capture).toHaveBeenCalledWith(7)
    fireEvent.pointerUp(bar, { pointerType: 'touch', clientX: 35 })
    expect(onPick).toHaveBeenCalledWith([0, 3])
  })
})
