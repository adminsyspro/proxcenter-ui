import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  updateSettings: vi.fn(),
  branding: { primaryColor: '' }
}))

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@core/hooks/useSettings', () => ({ useSettings: () => ({ settings: h.settings, updateSettings: h.updateSettings }) }))
vi.mock('@/contexts/BrandingContext', () => ({ useBranding: () => ({ branding: h.branding }) }))

import ThemeDropdown from './ThemeDropdown'

afterEach(cleanup)

beforeEach(() => {
  h.settings = { mode: 'dark', primaryColor: '#E57000', globalTheme: 'nord' }
  h.updateSettings = vi.fn()
  h.branding = { primaryColor: '' }
})

const open = () => {
  render(<ThemeDropdown />)
  fireEvent.click(screen.getByRole('button'))
}

describe('ThemeDropdown, colour of the global theme', () => {
  it('offers the colour of the active theme and applies it on demand', () => {
    open()
    fireEvent.click(screen.getByText('themeColor · Nord'))

    expect(h.updateSettings).toHaveBeenCalledWith({ primaryColor: '#88c0d0' })
  })

  it('shows it as selected once picked', () => {
    h.settings = { ...h.settings, primaryColor: '#88C0D0' }
    open()

    expect(screen.getByText('themeColor · Nord').parentElement?.querySelector('.ri-check-line')).not.toBeNull()
  })

  it('does not offer it for the ProxCenter theme', () => {
    h.settings = { ...h.settings, globalTheme: 'default' }
    open()

    expect(screen.queryByText(/themeColor/)).toBeNull()
  })

  it('does not offer it when the theme colour is already in the palette list', () => {
    h.settings = { ...h.settings, globalTheme: 'proxmoxClassic' }
    open()

    expect(screen.queryByText(/themeColor/)).toBeNull()
  })

  it('hides the colours when the white label sets one', () => {
    h.branding = { primaryColor: '#123456' }
    open()

    expect(screen.queryByText(/themeColor/)).toBeNull()
  })
})
