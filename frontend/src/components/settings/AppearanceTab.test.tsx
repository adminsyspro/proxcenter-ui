import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  settings: {} as Record<string, unknown>,
  updateSettings: (() => {}) as (patch: object) => void,
  resetSettings: (() => {}) as () => void
}))

vi.mock('next-intl', () => ({ useTranslations: () => h.t }))
vi.mock('@core/hooks/useSettings', () => ({
  useSettings: () => ({ settings: h.settings, updateSettings: h.updateSettings, resetSettings: h.resetSettings })
}))
vi.mock('@components/settings/BasemapCard', () => ({ default: () => null }))
vi.mock('@components/layout/shared/Logo', () => ({ LogoIcon: () => null }))

import AppearanceTab from './AppearanceTab'

const saved = () => screen.queryByText('settings.savedSuccess')

beforeEach(() => {
  h.updateSettings = vi.fn()
  h.resetSettings = vi.fn()
  h.settings = { mode: 'light', layout: 'vertical', globalTheme: 'default', density: 'comfortable' }
})

afterEach(cleanup)

describe('AppearanceTab', () => {
  it('saves the display mode and says so', () => {
    render(<AppearanceTab />)
    fireEvent.click(screen.getByText('settings.dark'))

    expect(h.updateSettings).toHaveBeenCalledWith({ mode: 'dark' })
    expect(saved()).toBeTruthy()
  })

  it('ignores a click on the value already chosen', () => {
    render(<AppearanceTab />)
    fireEvent.click(screen.getByText('settings.light'))
    fireEvent.click(screen.getByText('settings.expanded'))

    expect(h.updateSettings).not.toHaveBeenCalled()
  })

  it('saves the layout, the semi-dark menu, the tag style and the density', () => {
    render(<AppearanceTab />)
    fireEvent.click(screen.getByText('settings.collapsed'))
    fireEvent.click(screen.getByRole('switch'))
    fireEvent.click(screen.getByText('settings.inventoryTagStyle.dense'))
    fireEvent.click(screen.getByText('themes.density.compact'))

    expect(vi.mocked(h.updateSettings).mock.calls.map(c => c[0])).toEqual([
      { layout: 'collapsed' }, { semiDark: true }, { inventoryTagStyle: 'dense' }, { density: 'compact' }
    ])
  })

  it('describes the density in use, and nothing for one it does not know', () => {
    const { rerender } = render(<AppearanceTab />)
    expect(screen.getByText('themes.density.comfortableDesc')).toBeTruthy()

    h.settings = { ...h.settings, density: 'gone' }
    rerender(<AppearanceTab />)
    expect(screen.queryByText(/themes\.density\..*Desc/)).toBeNull()
  })

  it('filters the themes by category and applies the one clicked', () => {
    render(<AppearanceTab />)
    expect(screen.getByText('Glassmorphism')).toBeTruthy()

    fireEvent.click(screen.getByText('themes.categories.ide'))
    expect(screen.queryByText('Glassmorphism')).toBeNull()
    fireEvent.click(screen.getByText('Dracula'))
    expect(h.updateSettings).toHaveBeenCalledWith({ globalTheme: 'dracula' })
  })

  it('offers the background tint to the ProxCenter theme only', () => {
    const { rerender } = render(<AppearanceTab />)
    expect(screen.getByText('settings.backgroundTint')).toBeTruthy()

    h.settings = { ...h.settings, globalTheme: 'glassmorphism' }
    rerender(<AppearanceTab />)
    expect(screen.queryByText('settings.backgroundTint')).toBeNull()
    expect(screen.getByText('settings.blurIntensity')).toBeTruthy()
  })

  it('saves the refresh interval', () => {
    render(<AppearanceTab />)
    fireEvent.mouseDown(screen.getByRole('combobox'))
    fireEvent.click(within(screen.getByRole('listbox')).getByText('1 min'))

    expect(h.updateSettings).toHaveBeenCalledWith({ refreshInterval: 60 })
  })

  it('saves each slider under its own key', () => {
    h.settings = { ...h.settings, globalTheme: 'glassmorphism' }
    render(<AppearanceTab />)
    fireEvent.click(screen.getByText('settings.advancedCustomization'))
    const sliders = screen.getAllByRole('slider', { hidden: true })
    const values = [16, 90, 5, 20]
    sliders.forEach((slider, i) => fireEvent.change(slider, { target: { value: values[i] } }))

    expect(vi.mocked(h.updateSettings).mock.calls.map(c => c[0])).toEqual([
      { fontSize: 16 }, { uiScale: 90 }, { customBorderRadius: 5 }, { blurIntensity: 20 }
    ])
  })

  it('resets everything', () => {
    render(<AppearanceTab />)
    fireEvent.click(screen.getByText('common.reset'))

    expect(h.resetSettings).toHaveBeenCalledOnce()
  })
})
