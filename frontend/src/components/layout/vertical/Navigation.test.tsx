import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'

const h = vi.hoisted(() => ({ layout: 'hidden', below: true }))

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@core/hooks/useSettings', () => ({
  useSettings: () => ({ settings: { layout: h.layout, semiDark: false }, updateSettings: vi.fn() })
}))
vi.mock('./VerticalMenu', () => ({ default: () => <a href='#home'>Home</a> }))
vi.mock('@components/layout/shared/Logo', () => ({ default: () => <span>logo</span> }))
vi.mock('@menu/styles/vertical/verticalNavBgImage.module.css', () => ({ default: {} }))
vi.mock('@menu/vertical-menu', async () => {
  const { default: VerticalNav } = await import('@menu/components/vertical-menu/VerticalNav')

  return {
    default: VerticalNav,
    NavHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    NavCollapseIcons: () => null
  }
})

import { VerticalNavProvider } from '@menu/contexts/verticalNavContext'

import Navigation from './Navigation'
import { VERTICAL_NAV_ID } from './NavDrawerToggle'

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

const renderNavigation = () =>
  render(
    <VerticalNavProvider>
      <Navigation />
    </VerticalNavProvider>
  )

beforeEach(() => {
  h.layout = 'hidden'
})

afterEach(cleanup)

describe('Navigation of the vertical layout', () => {
  it('mounts the menu the drawer button controls in the hidden layout below the breakpoint', () => {
    setViewport(true)
    renderNavigation()

    expect(document.getElementById(VERTICAL_NAV_ID)).not.toBeNull()
  })

  it('keeps the hover strip of the hidden layout above the breakpoint', () => {
    setViewport(false)
    renderNavigation()

    expect(document.getElementById(VERTICAL_NAV_ID)).toBeNull()
  })

  it('gives the menu the id the drawer button points at', () => {
    h.layout = 'vertical'
    setViewport(false)
    renderNavigation()

    expect(document.getElementById(VERTICAL_NAV_ID)?.tagName).toBe('ASIDE')
  })
})
