'use client'

// React Imports
import { useMemo } from 'react'
import type { ReactNode } from 'react'

// MUI Imports
import { deepmerge } from '@mui/utils'
import { ThemeProvider, lighten, darken, createTheme } from '@mui/material/styles'
import type { CSSObject, Direction } from '@mui/material/styles'
import { colorChannel } from '@mui/system/colorManipulator'
import { AppRouterCacheProvider } from '@mui/material-nextjs/v14-appRouter'
import CssBaseline from '@mui/material/CssBaseline'
import GlobalStyles from '@mui/material/GlobalStyles'

// Third-party Imports
import { useMedia } from 'react-use'
import stylisRTLPlugin from 'stylis-plugin-rtl'

// Component Imports
import ModeChanger from './ModeChanger'

// Config Imports
import themeConfig from '@configs/themeConfig'
import primaryColorConfig from '@configs/primaryColorConfig'
import { getGlobalTheme, densityConfig, transitionConfig } from '@configs/globalThemesConfig'
import type { GlobalTheme } from '@configs/globalThemesConfig'
import { getLightBackground } from '@configs/lightBackgroundConfig'
import { getThemeTokens } from '@configs/globalThemeTokens'
import type { ThemeModeTokens } from '@configs/globalThemeTokens'
import { getThemeSignature } from '@configs/globalThemeSignatures'
import type { Density, HoverStyle, NavSelection, TableStyle, TabStyle, Texture, ThemeSignature } from '@configs/globalThemeSignatures'

// Hook Imports
import { useSettings } from '@core/hooks/useSettings'
import { useBranding } from '@/contexts/BrandingContext'
import { useLocale } from '@/contexts/LocaleContext'
import { resolveHexColor } from '@/lib/theme/hexColor'
import { buildGlobalThemeOverrides } from '@/lib/theme/globalThemePalette'
import { buildSignatureTypography } from '@/lib/theme/globalThemeTypography'
import { muiLocaleTheme } from '@/lib/i18n/muiLocale'

// Core Theme Imports
import defaultCoreTheme from '@core/theme'
import type { SystemMode } from '@core/theme/types'

/** Global CSS: a selector (or at-rule) and its declarations. */
type GlobalCss = Record<string, CSSObject>

/** The variants of a signature that need CSS; the others keep the core look. */
type VariantStyles<K extends string> = Partial<Record<K, GlobalCss>>

// Selectors of the application chrome
const NAV = '.ts-vertical-nav-root, .ts-vertical-nav-container, .ts-vertical-nav-bg-color-container'
const NAV_LABEL = '.ts-vertical-nav-root .ts-menu-section-label'
const NAV_HOVER = '.ts-vertical-nav-root .ts-menuitem-root > .ts-menu-button:hover'
const NAV_ACTIVE = '.ts-vertical-nav-root .ts-menuitem-root.ts-active > .ts-menu-button'
const NOT_FLOATING = ':not(.MuiPopover-paper):not(.MuiMenu-paper):not(.MuiAutocomplete-paper):not(.MuiDialog-paper)'

// Surfaces floating above the page: they must stay readable whatever is under them
const OVERLAYS = '.MuiDialog-paper, .MuiPopover-paper, .MuiMenu-paper, .MuiPopper-root > .MuiPaper-root, .MuiAutocomplete-paper, .MuiDrawer-paper'
const THEMED_CARD = '.MuiCard-root:not([style*="background"]):not(.no-theme-override)'

const ACCENT = 'var(--mui-palette-primary-main)'
const DIVIDER = 'var(--mui-palette-divider)'
const TEXT = 'var(--mui-palette-text-primary)'
const glow = (opacity: number) => `rgb(var(--mui-palette-primary-mainChannel) / ${opacity})`

// Glassmorphism: fine grain over the light spots, the frosted look of real glass
const GRAIN = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 0.5 0 0 0 0 0.5 0 0 0 0 0.5 0 0 0 0.07 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")`

// Light spots behind the content, so that the blur of the translucent surfaces
// has something to show. They start from the chosen primary colour, with a
// touch of violet and pink, kept faint so the page does not take a tint.
const glassBackdrop = (isLightMode: boolean) => {
  const a = isLightMode ? [0.16, 0.12, 0.1, 0.08] : [0.16, 0.2, 0.12, 0.08]

  return [
    GRAIN,
    `radial-gradient(circle at 10% 14%, ${glow(a[0])} 0, transparent 34%)`,
    `radial-gradient(circle at 88% 8%, rgba(139, 92, 246, ${a[1]}) 0, transparent 36%)`,
    `radial-gradient(circle at 72% 92%, rgba(236, 72, 153, ${a[2]}) 0, transparent 34%)`,
    `radial-gradient(circle at 26% 78%, ${glow(a[3])} 0, transparent 30%)`
  ].join(', ')
}

const glassStyles = (isLightMode: boolean, blur: string, tokens: ThemeModeTokens | undefined): GlobalCss => {
  // Glass of the sidebar. Channel based, so the semi-dark sidebar (data-dark)
  // keeps a dark glass in light mode. The header bar stays as in ProxCenter:
  // it blends into the page background.
  const chromeGlass = 'rgb(var(--mui-palette-background-paperChannel) / 0.5)'
  const overlay = isLightMode ? 'rgba(255, 255, 255, 0.82)' : 'rgba(26, 27, 35, 0.86)'
  const edge = isLightMode ? 'rgba(255, 255, 255, 0.75)' : 'rgba(255, 255, 255, 0.09)'
  const highlight = isLightMode ? 'rgba(255, 255, 255, 0.95)' : 'rgba(255, 255, 255, 0.1)'
  const depth = isLightMode ? 'rgba(31, 38, 135, 0.12)' : 'rgba(0, 0, 0, 0.35)'
  const glassPaper = tokens?.paper || 'var(--mui-palette-background-paper)'
  const nestedGlass = isLightMode ? 'rgba(255, 255, 255, 0.12)' : 'rgba(255, 255, 255, 0.03)'

  return {
    body: {
      backgroundImage: `${glassBackdrop(isLightMode)} !important`,
      backgroundAttachment: 'fixed !important'
    },
    'main, .ts-vertical-layout-content': {
      backgroundColor: 'transparent !important'
    },
    // The sidebar nests three layers: only the innermost one carries the glass,
    // otherwise the translucent layers stack up into an opaque panel
    '.ts-vertical-nav-root, .ts-vertical-nav-container': {
      backgroundColor: 'transparent !important'
    },
    '.ts-vertical-nav-bg-color-container': {
      backgroundColor: `${chromeGlass} !important`,
      backdropFilter: `${blur} !important`
    },
    '.ts-vertical-nav-root': {
      borderRight: `1px solid ${DIVIDER} !important`
    },
    // Only the surfaces laid on the page carry the glass. Inside them the paper
    // colour turns transparent: everything that paints background.paper (grids,
    // panels, nested boxes) inherits the glass instead of adding a layer, since
    // stacked translucent layers add up to white
    [`main .MuiPaper-root:not(main .MuiPaper-root .MuiPaper-root)${NOT_FLOATING}`]: {
      backgroundColor: `${glassPaper} !important`,
      '--mui-palette-background-paper': 'transparent'
    },
    // A card inside another one: a light veil without its own blur (a nested
    // backdrop blur only sees the white of its parent)
    [`.MuiPaper-root .MuiPaper-root${NOT_FLOATING}`]: {
      backgroundColor: `${nestedGlass} !important`,
      backdropFilter: 'none !important'
    },
    [THEMED_CARD]: {
      backdropFilter: `${blur} !important`,
      border: `1px solid ${edge} !important`,
      boxShadow: `inset 0 1px 0 0 ${highlight}, 0 8px 32px 0 ${depth} !important`
    },
    // Layers floating above the page (portals: poppers, popovers, modals, rich
    // tooltips) paint background.paper as the near opaque overlay glass, so
    // they stay readable whatever is under them
    '.MuiPopper-root, .MuiPopover-root, .MuiModal-root, .MuiTooltip-popper': {
      '--mui-palette-background-paper': overlay
    },
    '.MuiTooltip-tooltip': {
      backdropFilter: blur
    },
    [OVERLAYS]: {
      backgroundColor: `${overlay} !important`,
      '--mui-palette-background-paper': 'transparent',
      backgroundImage: 'none !important',
      backdropFilter: `${blur} !important`,
      border: `1px solid ${edge} !important`
    },

    // Sticky headers and pinned columns sit above scrolling rows: rather than an
    // opaque band, they blur what passes under them
    '.MuiTableCell-stickyHeader': {
      backgroundColor: 'transparent !important',
      backdropFilter: 'blur(14px)'
    },
    '.MuiDataGrid-root': {
      '--DataGrid-containerBackground': 'transparent',
      '--DataGrid-pinnedBackground': 'transparent'
    },
    '.MuiDataGrid-columnHeaders, .MuiDataGrid-cell--pinnedLeft, .MuiDataGrid-cell--pinnedRight, .MuiDataGrid-columnHeader--pinnedLeft, .MuiDataGrid-columnHeader--pinnedRight': {
      backdropFilter: 'blur(14px)'
    },
    '.MuiButton-contained.MuiButton-colorPrimary:hover': {
      filter: 'brightness(1.08)'
    }
  }
}

const neumorphismStyles = (): GlobalCss => ({
  [THEMED_CARD]: {
    border: 'none !important',
    boxShadow: 'var(--neu-card-shadow) !important'
  },
  '.MuiOutlinedInput-root': {
    boxShadow: 'var(--neu-input-shadow) !important',
    '& .MuiOutlinedInput-notchedOutline': {
      borderColor: 'transparent !important'
    },
    '&.Mui-focused .MuiOutlinedInput-notchedOutline': {
      borderColor: `${ACCENT} !important`
    }
  },
  '.MuiButton-contained': {
    boxShadow: 'var(--neu-button-shadow) !important'
  },
  '.MuiChip-filled': {
    boxShadow: 'var(--neu-chip-shadow) !important'
  },
  [OVERLAYS]: {
    boxShadow: 'var(--neu-dialog-shadow) !important',
    border: 'none !important'
  },
  [NAV]: {
    boxShadow: 'inset -4px 0 8px var(--neu-inset-dark), inset 4px 0 8px var(--neu-inset-light) !important'
  },
  '*::-webkit-scrollbar-thumb': {
    borderRadius: '10px !important'
  }
})

const terminalStyles = (isLightMode: boolean): GlobalCss => ({
  [THEMED_CARD]: {
    border: `1px solid ${DIVIDER} !important`
  },
  '.MuiButton-root, .MuiTab-root, .MuiTableHead-root .MuiTableCell-root': {
    textTransform: 'uppercase !important'
  },
  ...(!isLightMode && {
    [NAV_ACTIVE]: { textShadow: `0 0 10px ${ACCENT}` },
    '.MuiTab-root.Mui-selected': { textShadow: `0 0 10px ${ACCENT}` },
    '.MuiTabs-indicator': { boxShadow: `0 0 10px ${ACCENT}` },
    '.MuiOutlinedInput-root.Mui-focused .MuiOutlinedInput-notchedOutline': {
      boxShadow: `0 0 10px ${glow(0.3)}`
    },
    '.MuiButton-contained.MuiButton-colorPrimary:hover': {
      boxShadow: `0 0 15px ${glow(0.4)} !important`
    }
  })
})

const cyberpunkStyles = (isLightMode: boolean): GlobalCss => {
  const line = glow(isLightMode ? 0.3 : 0.35)

  return {
    '.ts-vertical-nav-root': {
      borderRight: `1px solid ${line} !important`
    },
    [NAV_LABEL]: {
      textTransform: 'uppercase !important',
      letterSpacing: '0.1em !important'
    },
    [THEMED_CARD]: {
      border: `1px solid ${line} !important`,
      ...(!isLightMode && {
        backgroundImage: `linear-gradient(180deg, ${glow(0.05)} 0%, transparent 100%) !important`
      })
    },
    [OVERLAYS]: {
      border: `1px solid ${line} !important`
    },
    '.MuiTableHead-root .MuiTableCell-root': {
      textTransform: 'uppercase !important',
      letterSpacing: '0.05em !important'
    },
    ...(!isLightMode && {
      [NAV_HOVER]: { textShadow: `0 0 10px ${ACCENT}` },
      '.MuiTab-root.Mui-selected': { textShadow: `0 0 10px ${ACCENT}` },
      '.MuiTabs-indicator': { boxShadow: `0 0 10px ${ACCENT}` },
      '.MuiButton-contained.MuiButton-colorPrimary': {
        boxShadow: `0 0 15px ${glow(0.4)} !important`,
        '&:hover': { boxShadow: `0 0 25px ${glow(0.6)} !important` }
      },
      '.MuiOutlinedInput-root.Mui-focused .MuiOutlinedInput-notchedOutline': {
        boxShadow: `0 0 10px ${glow(0.3)}`
      }
    })
  }
}

// Proxmox VE (ExtJS Crisp): flat panels with a thin border, grey title bars,
// grey grid headers
const proxmoxClassicStyles = (): GlobalCss => ({
  [THEMED_CARD]: {
    boxShadow: 'none !important'
  },
  '.MuiCardHeader-root': {
    backgroundColor: 'var(--mui-palette-customColors-tableHeaderBg)',
    borderBottom: `1px solid ${DIVIDER}`,
    paddingBlock: '8px'
  },
  '.MuiTableHead-root .MuiTableCell-root, .MuiDataGrid-columnHeader': {
    backgroundColor: 'var(--mui-palette-customColors-tableHeaderBg)',
    fontWeight: '700 !important'
  },
  '.MuiButton-root': {
    boxShadow: 'none !important'
  },
  [NAV_LABEL]: {
    textTransform: 'uppercase !important',
    fontSize: '11px !important',
    fontWeight: '600 !important'
  }
})

const minimalStyles = (): GlobalCss => ({
  [THEMED_CARD]: {
    boxShadow: 'none !important'
  },
  '.MuiButton-contained.MuiButton-colorPrimary, .MuiButton-contained.MuiButton-colorPrimary:hover': {
    boxShadow: 'none !important'
  },
  [OVERLAYS]: {
    border: `1px solid ${DIVIDER} !important`,
    boxShadow: '0 2px 8px rgba(0, 0, 0, 0.15) !important'
  }
})

const highContrastStyles = (): GlobalCss => ({
  '.ts-vertical-nav-root': {
    borderRight: `2px solid ${TEXT} !important`
  },
  [THEMED_CARD]: {
    border: `2px solid ${TEXT} !important`,
    boxShadow: 'none !important'
  },
  '.MuiTableHead-root .MuiTableCell-root': {
    borderBottom: `2px solid ${TEXT} !important`,
    fontWeight: '700 !important'
  },
  '.MuiOutlinedInput-root': {
    '& .MuiOutlinedInput-notchedOutline': {
      borderColor: `${TEXT} !important`,
      borderWidth: '2px !important'
    },
    '&.Mui-focused .MuiOutlinedInput-notchedOutline': {
      borderColor: `${ACCENT} !important`,
      borderWidth: '3px !important'
    }
  },
  '.MuiButton-contained': {
    fontWeight: '700 !important',
    boxShadow: 'none !important',
    border: `2px solid ${TEXT} !important`
  },
  '.MuiChip-root': {
    border: '2px solid currentColor !important',
    fontWeight: '600 !important'
  },
  '.MuiTabs-indicator': {
    height: '3px !important'
  },
  '.MuiTab-root.Mui-selected': {
    fontWeight: '700 !important'
  },
  [OVERLAYS]: {
    border: `2px solid ${TEXT} !important`,
    boxShadow: 'none !important'
  },
  // Links in the page content; the menu and the logo are links too but read as navigation
  'main a:not(.MuiButtonBase-root), .MuiLink-root': {
    textDecoration: 'underline !important'
  },
  '*:focus-visible': {
    outline: `3px solid ${ACCENT} !important`,
    outlineOffset: '2px !important'
  }
})

// ============================================================
// SIGNATURES - the personality of each theme beyond its colours
// (configs/globalThemeSignatures.ts)
// ============================================================

const HTABS = '.MuiTabs-root:not(.MuiTabs-vertical)'
const CUT = (size: number) => `polygon(0 0, calc(100% - ${size}px) 0, 100% ${size}px, 100% 100%, ${size}px 100%, 0 calc(100% - ${size}px))`

const tabStyles: VariantStyles<TabStyle> = {
  pill: {
    [`${HTABS} .MuiTabs-indicator`]: { display: 'none' },
    [`${HTABS} .MuiTab-root`]: {
      borderRadius: '999px !important',
      minHeight: '34px !important',
      margin: '6px 4px',
      paddingInline: '14px'
    },
    [`${HTABS} .MuiTab-root.Mui-selected`]: { backgroundColor: glow(0.14) }
  },
  editor: {
    [`${HTABS} .MuiTabs-indicator`]: { top: 0, bottom: 'auto' },
    [`${HTABS} .MuiTab-root`]: { borderRight: `1px solid ${DIVIDER}` },
    [`${HTABS} .MuiTab-root.Mui-selected`]: { backgroundColor: 'var(--mui-palette-action-selected)' }
  },
  // Proxmox VE tab strip: grey tabs, the active one takes the panel colour
  block: {
    [`${HTABS} .MuiTabs-indicator`]: { display: 'none' },
    [`${HTABS} .MuiTab-root`]: {
      backgroundColor: 'var(--mui-palette-customColors-tableHeaderBg)',
      border: `1px solid ${DIVIDER}`,
      borderRadius: '2px 2px 0 0',
      marginInlineEnd: '2px',
      marginTop: '4px'
    },
    [`${HTABS} .MuiTab-root.Mui-selected`]: {
      backgroundColor: 'var(--mui-palette-background-paper)',
      borderBottomColor: 'transparent'
    }
  }
}

const navSelectionStyles: VariantStyles<NavSelection> = {
  pill: {
    [NAV_ACTIVE]: {
      borderRadius: '999px !important',
      backgroundColor: `${glow(0.16)} !important`,
      boxShadow: 'none !important'
    }
  },
  text: {
    [NAV_ACTIVE]: {
      backgroundColor: 'transparent !important',
      boxShadow: 'none !important',
      color: `${ACCENT} !important`
    }
  }
}

const tableStyles: VariantStyles<TableStyle> = {
  striped: {
    '.MuiTableBody-root .MuiTableRow-root:nth-of-type(even), .MuiDataGrid-row.Mui-even': {
      backgroundColor: 'var(--mui-palette-action-hover)'
    }
  },
  ruled: {
    '.MuiTableCell-root:not(:last-of-type), .MuiDataGrid-cell, .MuiDataGrid-columnHeader': {
      borderRight: `1px solid ${DIVIDER}`
    }
  },
  plain: {
    '.MuiTableBody-root .MuiTableCell-root': { borderBottomColor: 'transparent !important' },
    '.MuiDataGrid-root': { '--DataGrid-rowBorderColor': 'transparent' }
  }
}

// Two classes, to win over the MUI defaults of the cells and menu items
const densityStyles: VariantStyles<Density> = {
  compact: {
    '.MuiTableCell-root.MuiTableCell-sizeMedium': { paddingBlock: '8px' },
    '.MuiMenuItem-root.MuiMenuItem-gutters': { minHeight: '30px' }
  },
  spacious: {
    '.MuiTableCell-root.MuiTableCell-sizeMedium': { paddingBlock: '18px' },
    '.MuiTableCell-root.MuiTableCell-sizeSmall': { paddingBlock: '10px' },
    '.MuiMenuItem-root.MuiMenuItem-gutters': { minHeight: '42px' }
  }
}

const textureStyles: VariantStyles<Texture> = {
  grid: {
    body: {
      backgroundImage: `linear-gradient(${glow(0.06)} 1px, transparent 1px), linear-gradient(90deg, ${glow(0.06)} 1px, transparent 1px)`,
      backgroundSize: '44px 44px',
      backgroundAttachment: 'fixed'
    }
  },
  scanlines: {
    body: {
      backgroundImage: 'repeating-linear-gradient(0deg, rgb(var(--mui-palette-text-primaryChannel) / 0.035) 0 1px, transparent 1px 3px)',
      backgroundAttachment: 'fixed'
    }
  }
}

const hoverStyles: VariantStyles<HoverStyle> = {
  lift: {
    '.MuiButton-root:hover, .MuiChip-clickable:hover, .MuiToggleButton-root:hover': { transform: 'translateY(-1px)' }
  },
  glow: {
    [`${THEMED_CARD}:hover`]: { boxShadow: `0 0 0 1px ${glow(0.35)}, 0 8px 28px ${glow(0.16)} !important` }
  },
  blur: {
    [`${THEMED_CARD}:hover`]: { backdropFilter: 'blur(20px) saturate(190%) !important' }
  },
  press: {
    '.MuiButton-root:active, .MuiIconButton-root:active, .MuiToggleButton-root:active': {
      boxShadow: 'var(--neu-input-shadow) !important',
      transform: 'translateY(1px)'
    }
  }
}

const promptStyles: GlobalCss = {
  '.pc-page-title::before': { content: '"> "', color: ACCENT },
  '.pc-page-title::after': {
    content: '"_"',
    marginLeft: '2px',
    color: ACCENT,
    animation: 'pc-cursor-blink 1.1s steps(1) infinite'
  },
  '@keyframes pc-cursor-blink': { '50%': { opacity: 0 } },
  '@media (prefers-reduced-motion: reduce)': { '.pc-page-title::after': { animation: 'none' } }
}

const cutCornerStyles: GlobalCss = {
  [THEMED_CARD]: { clipPath: CUT(12), borderRadius: '0 !important' },
  '.MuiButton-contained, .MuiButton-outlined': { clipPath: CUT(6), borderRadius: '0 !important' }
}

const variantCss = <K extends string>(styles: VariantStyles<K>, variant: K | undefined): GlobalCss =>
  (variant && styles[variant]) || {}

const signatureStyles = (signature: ThemeSignature): GlobalCss => [
  signature.font.heading ? { '.ts-menu-section-label': { fontFamily: signature.font.heading } } : {},
  variantCss(tabStyles, signature.tabs),
  variantCss(navSelectionStyles, signature.navSelection),
  variantCss(tableStyles, signature.tables),
  variantCss(densityStyles, signature.density),
  variantCss(textureStyles, signature.texture),
  variantCss(hoverStyles, signature.hover),
  signature.prompt ? promptStyles : {},
  signature.cutCorners ? cutCornerStyles : {}
].reduce<GlobalCss>((acc, part) => deepmerge(acc, part), {})

// Generate global CSS based on theme. Colours come from the palette (see
// configs/globalThemeTokens.ts); this only carries shapes and the effects that
// make a theme what it is.
const getGlobalThemeStyles = (
  globalTheme: GlobalTheme,
  mode: SystemMode,
  customBorderRadius: number | null | undefined,
  blurIntensity: number | null | undefined,
  fontSize: number | undefined,
  uiScale: number | undefined
): GlobalCss => {
  const themeStyles = globalTheme.styles
  const cssOverrides = globalTheme.cssOverrides?.[mode] || {}
  const tokens = getThemeTokens(globalTheme.id)
  const signature = getThemeSignature(globalTheme.id)
  const densityValue = densityConfig[themeStyles.density]?.multiplier || 1
  const transitions = transitionConfig[themeStyles.transitions] || transitionConfig.normal
  const hasCustomRadius = customBorderRadius !== null && customBorderRadius !== undefined

  // Use custom border radius if provided, otherwise use theme default
  const cardRadius = hasCustomRadius ? customBorderRadius : themeStyles.card.borderRadius
  const buttonRadius = hasCustomRadius ? Math.max(customBorderRadius - 2, 0) : themeStyles.button.borderRadius
  const badgeRadius = Math.max(buttonRadius * 2, 12)
  const inputRadius = hasCustomRadius ? Math.max(customBorderRadius - 2, 0) : themeStyles.input.borderRadius

  // Use custom blur intensity if provided and theme supports it
  const effectiveBlur = globalTheme.id === 'glassmorphism' && blurIntensity !== null && blurIntensity !== undefined
    ? `blur(${blurIntensity}px) saturate(180%)`
    : themeStyles.card.backdropFilter

  // Font size and UI scale
  const baseFontSize = (fontSize || 14) + (signature?.textBoost || 0)
  const scale = (uiScale || 100) / 100

  const isLightMode = mode === 'light'


  const effectsByTheme: Record<string, (() => GlobalCss) | undefined> = {
    glassmorphism: () => glassStyles(isLightMode, effectiveBlur, tokens?.[mode]),
    neumorphism: neumorphismStyles,
    terminal: () => terminalStyles(isLightMode),
    cyberpunk: () => cyberpunkStyles(isLightMode),
    proxmoxClassic: proxmoxClassicStyles,
    minimal: minimalStyles,
    highContrast: highContrastStyles
  }
  const themeEffects = effectsByTheme[globalTheme.id]

  const base: GlobalCss = {
    ':root': {
      // Density
      '--proxcenter-density': densityValue,

      // Transitions
      '--proxcenter-transition-duration': transitions.duration,
      '--proxcenter-transition-easing': transitions.easing,

      // Card styles
      '--proxcenter-card-radius': `${cardRadius}px`,
      '--proxcenter-card-shadow': isLightMode
        ? '0 2px 8px rgba(0,0,0,0.08), 0 1px 2px rgba(0,0,0,0.06)'
        : themeStyles.card.boxShadow,
      '--proxcenter-card-backdrop': effectiveBlur,
      '--proxcenter-card-border': themeStyles.card.border,

      // Button styles
      '--proxcenter-button-radius': `${buttonRadius}px`,
      '--proxcenter-badge-radius': `${badgeRadius}px`,

      // Input styles
      '--proxcenter-input-radius': `${inputRadius}px`,

      // Typography
      '--proxcenter-font-size': `${baseFontSize}px`,
      '--proxcenter-ui-scale': scale,

      // Gap between side by side panels (Settings menu and content)
      '--proxcenter-panel-gap': `${tokens?.panelGap || 0}px`,

      // Theme-specific CSS vars
      ...cssOverrides
    },

    // Apply base font size globally
    'html': {
      fontSize: `${baseFontSize}px !important`
    },

    // Apply UI scale
    'body': {
      zoom: scale !== 1 ? scale : undefined
    },

    // Apply card styles globally - mais PAS aux cartes qui ont un style inline ou une classe spécifique
    [THEMED_CARD]: {
      borderRadius: 'var(--proxcenter-card-radius) !important',
      boxShadow: 'var(--proxcenter-card-shadow) !important',
      border: themeStyles.card.border !== 'none'
        ? `${themeStyles.card.border} !important`
        : undefined,
      transition: `all var(--proxcenter-transition-duration) var(--proxcenter-transition-easing) !important`
    },

    // Cartes avec style inline - seulement le radius et transition
    '.MuiCard-root[style*="background"]': {
      borderRadius: 'var(--proxcenter-card-radius) !important',
      transition: `all var(--proxcenter-transition-duration) var(--proxcenter-transition-easing) !important`
    },

    // Apply button styles
    '.MuiButton-root': {
      borderRadius: 'var(--proxcenter-button-radius) !important',
      textTransform: `${themeStyles.button.textTransform} !important`,
      fontWeight: `${themeStyles.button.fontWeight} !important`,
      letterSpacing: themeStyles.button.letterSpacing || 'normal',
      transition: `all var(--proxcenter-transition-duration) var(--proxcenter-transition-easing) !important`,
      ...(themeStyles.button.boxShadow && !isLightMode && {
        boxShadow: themeStyles.button.boxShadow
      })
    },

    // A button group (split button) keeps its inner corners square: the rule
    // above would otherwise round every button and the group would look like
    // separate buttons side by side.
    '.MuiButtonGroup-root .MuiButtonGroup-firstButton, .MuiButtonGroup-root .MuiButtonGroup-middleButton': {
      borderTopRightRadius: '0 !important',
      borderBottomRightRadius: '0 !important'
    },
    '.MuiButtonGroup-root .MuiButtonGroup-lastButton, .MuiButtonGroup-root .MuiButtonGroup-middleButton': {
      borderTopLeftRadius: '0 !important',
      borderBottomLeftRadius: '0 !important'
    },

    // Apply input styles
    '.MuiOutlinedInput-root, .MuiFilledInput-root': {
      borderRadius: 'var(--proxcenter-input-radius) !important',
      transition: `all var(--proxcenter-transition-duration) var(--proxcenter-transition-easing) !important`,
      ...(themeStyles.input.boxShadow && !isLightMode && {
        boxShadow: themeStyles.input.boxShadow
      })
    },

    // Chip styles
    '.MuiChip-root': {
      borderRadius: 'var(--proxcenter-badge-radius) !important',
      transition: `all var(--proxcenter-transition-duration) var(--proxcenter-transition-easing) !important`
    },

    '.MuiBadge-badge': {
      borderRadius: 'var(--proxcenter-badge-radius) !important'
    },

    // Dialog styles
    '.MuiDialog-paper': {
      borderRadius: 'var(--proxcenter-card-radius) !important'
    },

    // Menu styles
    '.MuiMenu-paper, .MuiPopover-paper': {
      borderRadius: 'var(--proxcenter-card-radius) !important',
      boxShadow: 'var(--proxcenter-card-shadow) !important'
    },

    // Tab styles
    '.MuiTab-root': {
      transition: `color var(--proxcenter-transition-duration) var(--proxcenter-transition-easing), background-color var(--proxcenter-transition-duration) var(--proxcenter-transition-easing) !important`
    },

    // Tooltip
    '.MuiTooltip-tooltip': {
      borderRadius: `calc(var(--proxcenter-card-radius) / 2) !important`
    },

    // Alert
    '.MuiAlert-root': {
      borderRadius: 'var(--proxcenter-card-radius) !important'
    },

  }

  if (tokens) {
    // The modal backdrop of the dark scheme is tinted with the ProxCenter purple in globals.css
    base['html[data-dark]'] = { '--backdrop-color': `rgb(${colorChannel(tokens.dark.bg)} / 0.6)` }
  }

  // Deep merge: the effects and the signature refine selectors of the base, they do not replace them
  return [themeEffects ? themeEffects() : {}, signature ? signatureStyles(signature) : {}]
    .reduce((acc, part) => deepmerge(acc, part), base)
}

// MUI only declares this option once CssThemeVariables is augmented for the whole
// program, which also changes the type of every theme.vars. The provider reads it
// from the theme it is given (cssVariables is on below), so it is passed as is.
const CSS_VARIABLES_OPTIONS = { forceThemeRerender: true }

interface CustomThemeProviderProps {
  children?: ReactNode
  direction: Direction
  systemMode: SystemMode
}

const CustomThemeProvider = (props: Readonly<CustomThemeProviderProps>) => {
  // Props
  const { children, direction, systemMode } = props

  // Vars
  const isServer = typeof window === 'undefined'
  let currentMode: SystemMode

  // Hooks
  const { settings } = useSettings()
  const { branding } = useBranding()
  const { locale } = useLocale()
  const isDark = useMedia('(prefers-color-scheme: dark)', systemMode === 'dark')

  if (isServer) {
    currentMode = systemMode
  } else {
    if (settings.mode === 'system') {
      currentMode = isDark ? 'dark' : 'light'
    } else {
      currentMode = settings.mode
    }
  }

  // Get global theme configuration
  const globalTheme = useMemo(() => {
    return getGlobalTheme(settings.globalTheme || 'default')
  }, [settings.globalTheme])

  // Get light background configuration
  const lightBg = useMemo(() => {
    return getLightBackground(settings.lightBackground || 'neutral')
  }, [settings.lightBackground])

  // Generate global styles for the selected theme
  const globalStyles = useMemo(() => {
    const customBorderRadius = settings.customBorderRadius
    const blurIntensity = settings.blurIntensity
    const fontSize = settings.fontSize
    const uiScale = settings.uiScale
    const baseStyles = getGlobalThemeStyles(globalTheme, currentMode, customBorderRadius, blurIntensity, fontSize, uiScale)
    
    // Add light background overrides if in light mode (for non-neutral tints)
    if (currentMode === 'light' && lightBg.id !== 'neutral' && !getThemeTokens(globalTheme.id)) {
      return {
        ...baseStyles,
        ':root': {
          ...baseStyles[':root'],
          '--light-bg-body': lightBg.colors.body,
          '--light-bg-paper': lightBg.colors.paper,
          '--light-bg-paper-alt': lightBg.colors.paperAlt,
          '--light-bg-default': lightBg.colors.default,
          '--light-bg-hover': lightBg.colors.hover,
          '--light-bg-border': lightBg.colors.border,

          // Override MUI CSS variables for background
          '--mui-palette-background-default': lightBg.colors.body,
          '--mui-palette-background-paper': lightBg.colors.paper
        },

        // Page background - multiple selectors for specificity
        'body': {
          ...baseStyles['body'],
          backgroundColor: `${lightBg.colors.body} !important`
        },
        'html body': {
          backgroundColor: `${lightBg.colors.body} !important`
        },

        // Main content area
        'main': {
          backgroundColor: `${lightBg.colors.body} !important`
        },
        '.MuiContainer-root': {
          backgroundColor: 'transparent !important'
        },

        // Sidebar & Header
        '.MuiDrawer-paper': {
          backgroundColor: `${lightBg.colors.paper} !important`
        },
        '.MuiAppBar-root': {
          backgroundColor: `${lightBg.colors.paper} !important`
        },

        // ALL Paper components - maximum specificity
        '.MuiPaper-root': {
          backgroundColor: `${lightBg.colors.paper} !important`
        },
        'div.MuiPaper-root': {
          backgroundColor: `${lightBg.colors.paper} !important`
        },

        // Cards - multiple selectors for maximum coverage
        '.MuiCard-root': {
          backgroundColor: `${lightBg.colors.paper} !important`,
          borderColor: `${lightBg.colors.border} !important`
        },
        'div.MuiCard-root': {
          backgroundColor: `${lightBg.colors.paper} !important`,
          borderColor: `${lightBg.colors.border} !important`
        },
        '.MuiCard-root.MuiPaper-root': {
          backgroundColor: `${lightBg.colors.paper} !important`,
          borderColor: `${lightBg.colors.border} !important`
        },

        // Card content
        '.MuiCardContent-root': {
          backgroundColor: 'transparent !important'
        },

        // Cards with custom inline background - preserve their colors but add tinted border
        '.MuiCard-root[style*="background"]': {
          borderRadius: 'var(--proxcenter-card-radius, 12px) !important'
        },
        '.MuiCard-root[style*="linear-gradient"]': {
          borderRadius: 'var(--proxcenter-card-radius, 12px) !important'
        },

        // Dialogs
        '.MuiDialog-paper': {
          backgroundColor: `${lightBg.colors.paper} !important`
        },
        '.MuiDialog-paper.MuiPaper-root': {
          backgroundColor: `${lightBg.colors.paper} !important`
        },

        // Menus & Popovers
        '.MuiMenu-paper': {
          backgroundColor: `${lightBg.colors.paper} !important`,
          borderColor: `${lightBg.colors.border} !important`
        },
        '.MuiPopover-paper': {
          backgroundColor: `${lightBg.colors.paper} !important`,
          borderColor: `${lightBg.colors.border} !important`
        },
        '.MuiAutocomplete-paper': {
          backgroundColor: `${lightBg.colors.paper} !important`,
          borderColor: `${lightBg.colors.border} !important`
        },

        // Table
        '.MuiTableContainer-root': {
          backgroundColor: `${lightBg.colors.paper} !important`
        },
        '.MuiTableHead-root': {
          backgroundColor: `${lightBg.colors.default} !important`
        },
        '.MuiTableCell-head': {
          backgroundColor: `${lightBg.colors.default} !important`
        },
        '.MuiTableCell-root': {
          borderColor: `${lightBg.colors.border} !important`
        },

        // Inputs - outlined
        '.MuiOutlinedInput-root': {
          backgroundColor: `${lightBg.colors.paper} !important`
        },
        '.MuiOutlinedInput-notchedOutline': {
          borderColor: `${lightBg.colors.border} !important`
        },

        // Inputs - filled
        '.MuiFilledInput-root': {
          backgroundColor: `${lightBg.colors.default} !important`
        },
        '.MuiFilledInput-root:hover': {
          backgroundColor: `${lightBg.colors.hover} !important`
        },

        // Tabs
        '.MuiTabs-root': {
          backgroundColor: `${lightBg.colors.default} !important`
        },
        '.MuiTab-root': {
          backgroundColor: 'transparent !important'
        },

        // Tab panel
        '.MuiTabPanel-root': {
          backgroundColor: 'transparent !important'
        },

        // Accordion
        '.MuiAccordion-root': {
          backgroundColor: `${lightBg.colors.paper} !important`
        },

        // Alert standard variants
        '.MuiAlert-standard': {
          backgroundColor: `${lightBg.colors.default} !important`
        },
        '.MuiAlert-standard.MuiAlert-colorInfo': {
          backgroundColor: `${lightBg.colors.default} !important`
        },

        // Chip
        '.MuiChip-root': {
          borderColor: `${lightBg.colors.border} !important`
        },
        '.MuiChip-outlined': {
          borderColor: `${lightBg.colors.border} !important`
        },

        // Dividers
        '.MuiDivider-root': {
          borderColor: `${lightBg.colors.border} !important`
        },

        // List
        '.MuiList-root': {
          backgroundColor: 'transparent !important'
        },
        '.MuiListItem-root:hover': {
          backgroundColor: `${lightBg.colors.hover} !important`
        },

        // Select
        '.MuiSelect-select': {
          backgroundColor: 'transparent !important'
        },

        // Toggle buttons
        '.MuiToggleButtonGroup-root': {
          backgroundColor: `${lightBg.colors.default} !important`
        },
        '.MuiToggleButton-root': {
          borderColor: `${lightBg.colors.border} !important`
        }
      }
    }
    
    return baseStyles
  }, [globalTheme, currentMode, lightBg, settings.customBorderRadius, settings.blurIntensity, settings.fontSize, settings.uiScale])

  // Merge the primary color scheme override with the core theme
  const theme = useMemo(() => {
    // Branding primary color takes precedence over user setting.
    //
    // #754: both values are treated as untrusted here. lighten()/darken() throw
    // on anything MUI cannot parse, and this provider wraps the dashboard AND
    // the blank layout (login, setup), so one malformed branding colour used to
    // turn every page of the tenant into a 500 with no UI left to undo it. A
    // colour that cannot be repaired falls back to the shipped brand colour,
    // which keeps the instance usable while the administrator fixes the value.
    const brandingPrimaryColor = branding.primaryColor ? resolveHexColor(branding.primaryColor, '') : ''
    const effectivePrimaryColor = resolveHexColor(
      brandingPrimaryColor || settings.primaryColor,
      primaryColorConfig[0].main
    )

    // Build light palette with custom background
    const lightPalette = {
      primary: {
        main: effectivePrimaryColor,
        light: lighten(effectivePrimaryColor, 0.2),
        dark: darken(effectivePrimaryColor, 0.1)
      },
      background: {
        default: lightBg.colors.body,
        paper: lightBg.colors.paper
      },
      divider: lightBg.colors.border
    }

    const newTheme = {
      colorSchemes: {
        light: {
          palette: lightPalette
        },
        dark: {
          palette: {
            primary: {
              main: effectivePrimaryColor,
              light: lighten(effectivePrimaryColor, 0.2),
              dark: darken(effectivePrimaryColor, 0.1)
            }
          }
        }
      },
      cssVariables: {
        colorSchemeSelector: 'data'
      }
    }

    // A global theme other than ProxCenter brings its own palette, so every
    // component reading the palette follows it (the light tint is a ProxCenter
    // setting and does not apply on top of it).
    const themeTokens = getThemeTokens(settings.globalTheme)

    const themedPalette = themeTokens ? buildGlobalThemeOverrides(themeTokens, effectivePrimaryColor) : null

    const themeSignature = getThemeSignature(settings.globalTheme)

    const coreTheme = [
      themedPalette ? { ...newTheme, colorSchemes: {} } : newTheme,
      themedPalette || {},
      themeSignature ? buildSignatureTypography(themeSignature) : {}
    ].reduce((acc, part) => deepmerge(acc, part), defaultCoreTheme(settings, currentMode, direction))

    // MUI's own texts (pagination, autocomplete, data grid) in the UI language;
    // the app's overrides are merged last and keep precedence.
    return createTheme(deepmerge(muiLocaleTheme(locale), coreTheme))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.primaryColor, branding.primaryColor, settings.skin, settings.globalTheme, settings.lightBackground, settings.customBorderRadius, settings.blurIntensity, settings.density, currentMode, lightBg, locale])

  return (
    <AppRouterCacheProvider
      options={{
        prepend: true,
        ...(direction === 'rtl' && {
          key: 'rtl',
          stylisPlugins: [stylisRTLPlugin]
        })
      }}
    >
      <ThemeProvider
        theme={theme}
        defaultMode={systemMode}
        modeStorageKey={`${themeConfig.templateName.toLowerCase().split(' ').join('-')}-mui-template-mode`}
        {...CSS_VARIABLES_OPTIONS}
      >
        <>
          <ModeChanger systemMode={systemMode} />
          <CssBaseline />
          <GlobalStyles styles={globalStyles} />
          {children}
        </>
      </ThemeProvider>
    </AppRouterCacheProvider>
  )
}

export default CustomThemeProvider
