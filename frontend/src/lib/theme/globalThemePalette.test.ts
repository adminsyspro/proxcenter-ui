import { describe, expect, it } from 'vitest'
import { getContrastRatio } from '@mui/system/colorManipulator'

import globalThemesConfig from '@configs/globalThemesConfig'
import globalThemeTokens, { getThemeTokens } from '@configs/globalThemeTokens'
import type { ThemeModeTokens } from '@configs/globalThemeTokens'

import { alwaysDarkSurface, buildGlobalThemeOverrides, buildModePalette, readableOn } from './globalThemePalette'

const minimal: ThemeModeTokens = {
  bg: '#101010',
  paper: '#202020',
  paperAlt: '#181818',
  raised: '#303030',
  textChannel: '240 240 240'
}

describe('global theme tokens', () => {
  it('covers every theme but ProxCenter, which keeps the core palette', () => {
    const ids = globalThemesConfig.map(theme => theme.id).filter(id => id !== 'default')

    expect(Object.keys(globalThemeTokens).sort()).toEqual([...ids].sort())
    expect(getThemeTokens('default')).toBeUndefined()
    expect(getThemeTokens(undefined)).toBeUndefined()
    expect(getThemeTokens('nord')).toBe(globalThemeTokens.nord)
  })

  it.each(Object.entries(globalThemeTokens).flatMap(([id, t]) => [[id, 'dark', t.dark], [id, 'light', t.light]] as const))(
    '%s %s: text stays readable on the surfaces',
    (_id, _mode, t) => {
      const text = `rgb(${t.textChannel.split(' ').join(', ')})`
      const opaque = [t.bg, t.paperSolid ?? t.paper].filter(c => c.startsWith('#'))

      for (const surface of opaque) {
        expect(getContrastRatio(text, surface)).toBeGreaterThanOrEqual(4.5)
      }
    }
  )
})

describe('readableOn', () => {
  it('picks black on light colours and white on dark ones', () => {
    expect(readableOn('#ffff00')).toBe('#000000')
    expect(readableOn('#1a202c')).toBe('#ffffff')
  })
})

describe('buildModePalette', () => {
  it('derives text, divider and actions from the text channel', () => {
    const palette = buildModePalette(minimal, 'light', '#5e81ac')

    expect(palette.background).toEqual({ default: '#101010', paper: '#202020' })
    expect(palette.divider).toBe('rgba(240, 240, 240, 0.12)')
    expect(palette.dividerChannel).toBe('240 240 240')
    expect(palette.text.primary).toBe('rgba(240, 240, 240, 0.92)')
    expect(palette.text.primaryChannel).toBe('240 240 240')
    expect(palette.action.hover).toBe('rgba(240, 240, 240, 0.06)')
    expect(palette.primary.main).toBe('#5e81ac')
    expect(palette.primary.contrastText).toBe('#ffffff')
    expect(palette.customColors.tableHeaderBg).toBe('#181818')
    expect(palette).not.toHaveProperty('Tooltip')
    expect(palette).not.toHaveProperty('success')
  })

  it('uses the explicit text, divider and status colours when given', () => {
    const palette = buildModePalette(
      { ...minimal, divider: '#ffffff', textPrimary: '#ffffff', textSecondary: '#e6e6e6', warning: '#ffff00' },
      'dark',
      '#ffff00'
    )

    expect(palette.divider).toBe('#ffffff')
    expect(palette.dividerChannel).toBe('255 255 255')
    expect(palette.text.secondary).toBe('#e6e6e6')
    expect(palette.text.secondaryChannel).toBe('230 230 230')
    expect(palette.warning?.main).toBe('#ffff00')
    expect(palette.warning?.contrastText).toBe('#000000')
    expect(palette.Tooltip).toEqual({ bg: '#303030' })
    expect(palette.customColors.tooltipText).toBe('#ffffff')
  })
})

describe('buildGlobalThemeOverrides', () => {
  it('builds both colour schemes and keeps the chosen primary colour in both', () => {
    const tokens = globalThemeTokens.nord
    const result = buildGlobalThemeOverrides(tokens, '#E57000')

    expect(result.mainColorChannels).toEqual({ light: tokens.light.textChannel, dark: tokens.dark.textChannel })
    expect(result.colorSchemes.dark.palette.background.default).toBe(tokens.dark.bg)
    expect(result.colorSchemes.light.palette.background.paper).toBe(tokens.light.paper)
    expect(result.colorSchemes.light.palette.primary.main).toBe('#E57000')
    expect(result.colorSchemes.dark.palette.primary.main).toBe('#E57000')
  })
})

describe('alwaysDarkSurface', () => {
  it('keeps the shipped dark colours for ProxCenter', () => {
    const bar = alwaysDarkSurface(undefined)

    expect(bar.paper).toBe('#1e1e2d')
    expect(bar.bg).toBe('#151521')
    expect(bar.line).toBe('#2a2a3c')
    expect(bar.ink(0.9)).toBe('rgba(231, 227, 252, 0.9)')
    expect(bar.solid).toBe('#1e1e2d')
    expect(bar.solidBg).toBe('#151521')
    expect(bar.panel).toBe('#1e1e2d')
    expect(bar.backdrop).toBeUndefined()
  })

  it('follows the dark variant of a theme, opaque even for glass', () => {
    const glass = alwaysDarkSurface(globalThemeTokens.glassmorphism)
    const nord = alwaysDarkSurface(globalThemeTokens.nord)

    expect(glass.solid).toBe(globalThemeTokens.glassmorphism.dark.paperSolid)
    expect(glass.paper).toBe('rgb(26 27 35 / 0.62)')
    expect(glass.panel).toBe('transparent')
    expect(glass.backdrop).toMatch(/^blur\(/)
    expect(nord.panel).toBe('#3b4252')
    expect(nord.paper).toBe('#3b4252')
    expect(nord.bg).toBe('#2e3440')
    expect(nord.line).toBe('rgba(236, 239, 244, 0.1)')
  })
})
