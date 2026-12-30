import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import VerticalNavContext from '../../contexts/verticalNavContext'

import NavCollapseIcons from './NavCollapseIcons'

afterEach(cleanup)

const renderIcons = (state: { isBreakpointReached?: boolean; isCollapsed?: boolean }, onClick = vi.fn()) => {
  const ctx = { ...state, collapseVerticalNav: vi.fn(), toggleVerticalNav: vi.fn() }

  render(
    <VerticalNavContext.Provider value={ctx as never}>
      <NavCollapseIcons closeLabel='Close navigation' layoutLabel='Change the menu layout' onClick={onClick} />
    </VerticalNavContext.Provider>
  )

  return { ctx, onClick }
}

describe('NavCollapseIcons, buttons of the menu header', () => {
  it('names the drawer close button and closes on Enter', () => {
    const { ctx } = renderIcons({ isBreakpointReached: true })

    fireEvent.keyDown(screen.getByRole('button', { name: 'Close navigation' }), { key: 'Enter' })

    expect(ctx.toggleVerticalNav).toHaveBeenCalledWith(false)
  })

  it('closes the drawer on Space as well', () => {
    const { ctx } = renderIcons({ isBreakpointReached: true })

    fireEvent.keyDown(screen.getByRole('button', { name: 'Close navigation' }), { key: ' ' })

    expect(ctx.toggleVerticalNav).toHaveBeenCalledWith(false)
  })

  it('names the layout button of the expanded menu and runs it from the keyboard', () => {
    const { ctx, onClick } = renderIcons({ isCollapsed: false })

    fireEvent.keyDown(screen.getByRole('button', { name: 'Change the menu layout' }), { key: 'Enter' })

    expect(ctx.collapseVerticalNav).toHaveBeenCalledWith(true)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('names the layout button of the collapsed menu and runs it from the keyboard', () => {
    const { ctx, onClick } = renderIcons({ isCollapsed: true })

    fireEvent.keyDown(screen.getByRole('button', { name: 'Change the menu layout' }), { key: ' ' })

    expect(ctx.collapseVerticalNav).toHaveBeenCalledWith(false)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('leaves other keys alone', () => {
    const { ctx, onClick } = renderIcons({ isCollapsed: false })

    fireEvent.keyDown(screen.getByRole('button', { name: 'Change the menu layout' }), { key: 'a' })

    expect(ctx.collapseVerticalNav).not.toHaveBeenCalled()
    expect(onClick).not.toHaveBeenCalled()
  })
})
