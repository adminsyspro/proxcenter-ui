import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, screen } from '@testing-library/react'
import { useTheme } from '@mui/material/styles'

import globalThemeTokens from '@configs/globalThemeTokens'

// `@core/theme` pulls a Google font through the Next build pipeline at import time.
vi.mock('next/font/google', () => ({ Inter: () => ({ style: { fontFamily: 'Inter' } }) }))

const h = vi.hoisted(() => ({
  branding: { primaryColor: '' } as { primaryColor: string },
  settings: {} as Record<string, unknown>
}))

vi.mock('@/contexts/BrandingContext', () => ({ useBranding: () => ({ branding: h.branding }) }))
vi.mock('@core/hooks/useSettings', () => ({ useSettings: () => ({ settings: h.settings }) }))
vi.mock('./ModeChanger', () => ({ default: () => null }))

import CustomThemeProvider from './index'

afterEach(cleanup)

beforeEach(() => {
  h.branding = { primaryColor: '' }
  h.settings = { mode: 'light', skin: 'default', primaryColor: '#E57000', globalTheme: 'nord', lightBackground: 'warm' }
})

const PaletteProbe = () => {
  const theme = useTheme() as any
  const light = theme.colorSchemes.light.palette
  const dark = theme.colorSchemes.dark.palette

  return (
    <output>
      {[light.background.default, light.background.paper, light.primary.main, dark.background.paper, dark.primary.main].join('|')}
    </output>
  )
}

const renderProbe = () =>
  render(
    <CustomThemeProvider direction='ltr' systemMode='light'>
      <PaletteProbe />
    </CustomThemeProvider>
  )

const probe = () => screen.getByRole('status').textContent?.split('|')

describe('global theme palette in the provider', () => {
  it('gives both colour schemes the surfaces of the theme, over the ProxCenter light tint', () => {
    const { light, dark } = globalThemeTokens.nord

    renderProbe()

    expect(probe()).toEqual([light.bg, light.paper, '#E57000', dark.paper, '#E57000'])
  })

  it('keeps the colour the user picked, whatever the theme', () => {
    h.settings = { ...h.settings, primaryColor: '#FFD200' }
    renderProbe()

    expect(probe()?.[2]).toBe('#FFD200')
    expect(probe()?.[4]).toBe('#FFD200')
  })

  it('keeps a primary colour set by the white label', () => {
    h.branding = { primaryColor: '#00ECB2' }
    renderProbe()

    expect(probe()?.[2]).toBe('#00ECB2')
    expect(probe()?.[4]).toBe('#00ECB2')
  })

  it('leaves the ProxCenter theme on its own palette', () => {
    h.settings = { ...h.settings, globalTheme: 'default', lightBackground: 'neutral' }
    renderProbe()

    expect(probe()?.[3]).toBe('#1E1E2D')
    expect(probe()?.[2]).toBe('#E57000')
  })
})

describe('global CSS of each theme', () => {
  const css = () => Array.from(document.querySelectorAll('style')).map(s => [s.textContent, ...Array.from(s.sheet?.cssRules ?? []).map(r => r.cssText)].join('\n')).join('\n')

  it.each([
    ['glassmorphism', 'blur(20px)'], ['neumorphism', '--neu-card-shadow'], ['terminal', 'pc-cursor-blink'], ['cyberpunk', 'clip-path'],
    ['proxmoxClassic', '.MuiCardHeader-root'], ['minimal', '.MuiChip-root'], ['highContrast', 'focus-visible']
  ])('%s brings its own effects, in both modes', (globalTheme, marker) => {
    for (const mode of ['light', 'dark']) {
      h.settings = { ...h.settings, mode, globalTheme, blurIntensity: 20, customBorderRadius: 5, uiScale: 110 }
      renderProbe()

      expect(css()).toContain(marker)
      expect(css()).toMatch(/--proxcenter-card-radius: ?5px/)
      cleanup()
    }
  })

  it('tints the ProxCenter surfaces in light mode only', () => {
    h.settings = { ...h.settings, globalTheme: 'default' }
    renderProbe()
    expect(css()).toContain('--light-bg-body')
    cleanup()

    h.settings = { ...h.settings, mode: 'system' }
    renderProbe()
    expect(css()).toContain('--light-bg-body')
    cleanup()

    h.settings = { ...h.settings, mode: 'dark' }
    renderProbe()
    expect(css()).not.toContain('--light-bg-body')
  })
})
