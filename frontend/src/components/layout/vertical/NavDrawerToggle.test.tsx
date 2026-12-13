import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const h = vi.hoisted(() => ({ pathname: '/home', below: true }))

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('next/navigation', () => ({ usePathname: () => h.pathname }))
vi.mock('@menu/styles/vertical/verticalNavBgImage.module.css', () => ({ default: {} }))

import { VerticalNavProvider } from '@menu/contexts/verticalNavContext'
import VerticalNav from '@menu/components/vertical-menu/VerticalNav'

import NavDrawerToggle, { VERTICAL_NAV_ID } from './NavDrawerToggle'

const setViewport = (below: boolean) => {
  h.below = below
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: h.below,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  }))
}

const Shell = () => (
  <VerticalNavProvider>
    <NavDrawerToggle />
    <VerticalNav id={VERTICAL_NAV_ID} transitionDuration={0}>
      <a href='#home'>Home</a>
      <a href='#inventory'>Inventory</a>
    </VerticalNav>
  </VerticalNavProvider>
)

const renderShell = () => {
  const view = render(<Shell />)

  return {
    ...view,
    nav: () => document.getElementById(VERTICAL_NAV_ID) as HTMLElement,
    toggle: () => screen.getByRole('button', { name: /navbar\.(open|close)Navigation/ })
  }
}

beforeEach(() => {
  h.pathname = '/home'
  setViewport(true)
})

afterEach(cleanup)

describe('NavDrawerToggle, menu button of the vertical layout', () => {
  it('shows no button while the side menu is on screen', () => {
    setViewport(false)
    renderShell()

    expect(screen.queryByRole('button', { name: /navbar\.openNavigation/ })).toBeNull()
  })

  it('offers a labelled button tied to the menu below the breakpoint', () => {
    const { toggle } = renderShell()

    expect(toggle()).toHaveAttribute('aria-label', 'navbar.openNavigation')
    expect(toggle()).toHaveAttribute('aria-controls', VERTICAL_NAV_ID)
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens the menu as a drawer and moves the focus into it', () => {
    const { toggle, nav } = renderShell()

    fireEvent.click(toggle())

    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    expect(toggle()).toHaveAttribute('aria-label', 'navbar.closeNavigation')
    expect(nav()).toHaveClass('ts-toggled')
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Home' }))
  })

  it('closes on Escape and gives the focus back to the button', () => {
    const { toggle, nav } = renderShell()

    fireEvent.click(toggle())
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(nav()).not.toHaveClass('ts-toggled')
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(toggle())
  })

  it('ignores Escape while the drawer is closed', () => {
    const { toggle } = renderShell()
    const outside = document.createElement('input')

    document.body.appendChild(outside)
    outside.focus()
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('closes on a click on the backdrop', () => {
    const { toggle, nav } = renderShell()

    fireEvent.click(toggle())
    fireEvent.click(screen.getByRole('button', { name: 'backdrop' }))

    expect(nav()).not.toHaveClass('ts-toggled')
    expect(document.activeElement).toBe(toggle())
  })

  it('closes after moving to another page', () => {
    const { toggle, nav, rerender } = renderShell()

    fireEvent.click(toggle())
    h.pathname = '/infrastructure/inventory'
    act(() => rerender(<Shell />))

    expect(nav()).not.toHaveClass('ts-toggled')
  })

  it('takes the menu out of the tab order while it is off screen', () => {
    const { toggle, nav } = renderShell()

    expect(nav()).toHaveAttribute('inert')

    fireEvent.click(toggle())

    expect(nav()).not.toHaveAttribute('inert')
  })

  it('keeps the side menu reachable above the breakpoint', () => {
    setViewport(false)
    const { nav } = renderShell()

    expect(nav()).not.toHaveAttribute('inert')
  })
})
