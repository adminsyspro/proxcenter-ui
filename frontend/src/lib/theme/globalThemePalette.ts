import { colorChannel, darken, getContrastRatio, lighten } from '@mui/system/colorManipulator'

import type { ThemeModeTokens, ThemeTokens } from '@configs/globalThemeTokens'

type Mode = 'light' | 'dark'

const rgba = (channel: string, opacity: number) => `rgba(${channel.trim().split(/\s+/).join(', ')}, ${opacity})`

/** Text colour on the given colour, with the rule of MUI (white from a 3:1 contrast). */
export const readableOn = (color: string): string =>
  getContrastRatio(color, '#ffffff') >= 3 ? '#ffffff' : '#000000'

const augment = (main: string) => ({
  main,
  light: lighten(main, 0.2),
  dark: darken(main, 0.12),
  contrastText: readableOn(main)
})

/** MUI palette of one mode built from the tokens of a theme. */
export const buildModePalette = (tokens: ThemeModeTokens, mode: Mode, primary: string) => {
  const ch = tokens.textChannel
  const divider = tokens.divider ?? rgba(ch, 0.12)
  const textPrimary = tokens.textPrimary ?? rgba(ch, 0.92)
  const textSecondary = tokens.textSecondary ?? rgba(ch, 0.68)

  const semantic = (['success', 'error', 'warning', 'info'] as const).reduce<
    Partial<Record<'success' | 'error' | 'warning' | 'info', ReturnType<typeof augment>>>
  >(
    (acc, key) => {
      const value = tokens[key]

      if (value) acc[key] = augment(value)

      return acc
    },
    {}
  )

  return {
    primary: augment(primary),
    ...semantic,
    background: { default: tokens.bg, paper: tokens.paper },
    divider,
    dividerChannel: colorChannel(divider),
    text: {
      primary: textPrimary,
      secondary: textSecondary,
      disabled: rgba(ch, 0.4),
      primaryChannel: colorChannel(textPrimary),
      secondaryChannel: colorChannel(textSecondary)
    },
    action: {
      active: rgba(ch, 0.6),
      hover: rgba(ch, 0.06),
      selected: rgba(ch, 0.1),
      disabled: rgba(ch, 0.3),
      disabledBackground: rgba(ch, 0.12),
      focus: rgba(ch, 0.12),
      activeChannel: ch,
      selectedChannel: ch
    },
    Avatar: { defaultBg: tokens.raised },
    FilledInput: { bg: rgba(ch, 0.06), hoverBg: rgba(ch, 0.08), disabledBg: rgba(ch, 0.04) },
    ...(mode === 'dark' && { Tooltip: { bg: tokens.raised } }),
    customColors: {
      bodyBg: tokens.bg,
      chatBg: tokens.paperAlt,
      greyLightBg: tokens.paperAlt,
      tableHeaderBg: tokens.paperAlt,
      trackBg: tokens.raised,
      inputBorder: rgba(ch, 0.24),
      ...(mode === 'dark' && { tooltipText: textPrimary })
    }
  }
}

/**
 * Theme fragment to deepmerge into the core theme: both colour schemes and the
 * text channels the core palette derives some colours from. The primary colour
 * stays the one the user (or the white label) chose: a theme never replaces it.
 */
export const buildGlobalThemeOverrides = (tokens: ThemeTokens, primary: string) => ({
  mainColorChannels: {
    light: tokens.light.textChannel,
    dark: tokens.dark.textChannel
  },
  colorSchemes: {
    light: { palette: buildModePalette(tokens.light, 'light', primary) },
    dark: { palette: buildModePalette(tokens.dark, 'dark', primary) }
  }
})

const SHIPPED_DARK = { paper: '#1e1e2d', bg: '#151521', textChannel: '231 227 252' }

/**
 * Colours of a surface that stays dark in both modes (the taskbar): the dark
 * variant of the active theme, or the shipped dark palette for ProxCenter.
 * On a theme with translucent surfaces (glass) the bar is a dark glass: the
 * outer surface is translucent and blurred, the panels inside it transparent,
 * so the layers do not stack into an opaque band.
 */
export const alwaysDarkSurface = (tokens: ThemeTokens | undefined) => {
  const dark = tokens?.dark
  const solid = dark?.paperSolid ?? dark?.paper ?? SHIPPED_DARK.paper
  const textChannel = dark?.textChannel ?? SHIPPED_DARK.textChannel
  const translucent = Boolean(dark?.paperSolid)

  return {
    /** Opaque colours, for the palette of the components inside the bar. */
    solid,
    solidBg: dark?.bg ?? SHIPPED_DARK.bg,
    paper: translucent ? `rgb(${colorChannel(solid)} / 0.62)` : solid,
    panel: translucent ? 'transparent' : solid,
    bg: translucent ? 'rgb(0 0 0 / 0.16)' : (dark?.bg ?? SHIPPED_DARK.bg),
    backdrop: translucent ? 'blur(16px) saturate(160%)' : undefined,
    line: dark ? rgba(textChannel, 0.1) : '#2a2a3c',
    ink: (opacity: number) => rgba(textChannel, opacity)
  }
}
