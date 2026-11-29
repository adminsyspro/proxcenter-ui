'use client'

// React Imports
import { useMemo } from 'react'

// MUI Imports
import { deepmerge } from '@mui/utils'
import { ThemeProvider, lighten, darken, createTheme } from '@mui/material/styles'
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
import globalThemesConfig, { getGlobalTheme, densityConfig, transitionConfig } from '@configs/globalThemesConfig'
import lightBackgroundConfig, { getLightBackground } from '@configs/lightBackgroundConfig'
import { getThemeTokens } from '@configs/globalThemeTokens'

// Hook Imports
import { useSettings } from '@core/hooks/useSettings'
import { useBranding } from '@/contexts/BrandingContext'
import { resolveHexColor } from '@/lib/theme/hexColor'
import { buildGlobalThemeOverrides } from '@/lib/theme/globalThemePalette'

// Core Theme Imports
import defaultCoreTheme from '@core/theme'

// Selectors of the application chrome
const HEADER = '.ts-vertical-layout-header, .ts-horizontal-layout-header'
const NAVBAR = '.ts-vertical-layout-navbar, .ts-horizontal-layout-navbar'
const NAV = '.ts-vertical-nav-root, .ts-vertical-nav-container, .ts-vertical-nav-bg-color-container'
const NAV_LABEL = '.ts-vertical-nav-root .ts-menu-section-label'
const NAV_HOVER = '.ts-vertical-nav-root .ts-menuitem-root > .ts-menu-button:hover'
const NAV_ACTIVE = '.ts-vertical-nav-root .ts-menuitem-root.ts-active > .ts-menu-button'
const OVERLAYS = '.MuiDialog-paper, .MuiPopover-paper, .MuiMenu-paper'
const THEMED_CARD = '.MuiCard-root:not([style*="background"]):not(.no-theme-override)'
const MONO_TARGETS = 'body, .MuiTypography-root, .MuiButton-root, .MuiInputBase-root, .MuiMenuItem-root, .MuiTableCell-root, .MuiChip-root, .MuiTab-root, .MuiTooltip-tooltip, .MuiListItemText-root, .ts-menu-button, .ts-menu-section-label'

const ACCENT = 'var(--mui-palette-primary-main)'
const DIVIDER = 'var(--mui-palette-divider)'
const TEXT = 'var(--mui-palette-text-primary)'
const glow = opacity => `rgb(var(--mui-palette-primary-mainChannel) / ${opacity})`

// Themes whose active menu item carries a bar in the accent colour
const themesWithNavAccentBar = ['proxmoxClassic', 'terminal', 'cyberpunk', 'nord', 'dracula', 'oneDark']

// Glassmorphism: light spots fixed behind the content, so that the blur of the
// translucent surfaces has something to show.
const glassBackdrop = isLightMode => {
  const a = isLightMode ? [0.32, 0.24, 0.2] : [0.24, 0.26, 0.16]

  return [
    `radial-gradient(circle at 10% 14%, rgba(34, 211, 238, ${a[0]}) 0, transparent 34%)`,
    `radial-gradient(circle at 88% 8%, rgba(139, 92, 246, ${a[1]}) 0, transparent 36%)`,
    `radial-gradient(circle at 72% 92%, rgba(236, 72, 153, ${a[2]}) 0, transparent 34%)`,
    `radial-gradient(circle at 26% 78%, rgba(59, 130, 246, ${a[2]}) 0, transparent 30%)`
  ].join(', ')
}

const glassStyles = (isLightMode, blur, tokens) => {
  // One glass for the sidebar and the header bar. Channel based, so the
  // semi-dark sidebar (data-dark) keeps a dark glass in light mode.
  const chromeGlass = 'rgb(var(--mui-palette-background-paperChannel) / 0.5)'
  const overlay = isLightMode ? 'rgba(255, 255, 255, 0.82)' : 'rgba(22, 26, 48, 0.84)'
  const edge = isLightMode ? 'rgba(255, 255, 255, 0.75)' : 'rgba(255, 255, 255, 0.09)'
  const highlight = isLightMode ? 'rgba(255, 255, 255, 0.95)' : 'rgba(255, 255, 255, 0.1)'
  const depth = isLightMode ? 'rgba(31, 38, 135, 0.12)' : 'rgba(0, 0, 0, 0.35)'
  const solid = tokens?.paperSolid || 'var(--mui-palette-background-default)'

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
    [NAVBAR]: {
      backgroundColor: `${chromeGlass} !important`,
      backdropFilter: `${blur} !important`,
      border: `1px solid ${edge} !important`
    },
    [THEMED_CARD]: {
      backdropFilter: `${blur} !important`,
      border: `1px solid ${edge} !important`,
      boxShadow: `inset 0 1px 0 0 ${highlight}, 0 8px 32px 0 ${depth} !important`
    },
    [OVERLAYS]: {
      backgroundColor: `${overlay} !important`,
      backgroundImage: 'none !important',
      backdropFilter: `${blur} !important`,
      border: `1px solid ${edge} !important`
    },

    // Sticky and pinned areas sit above scrolling content: they stay opaque
    '.MuiTableCell-stickyHeader': {
      backgroundColor: `${solid} !important`
    },
    '.MuiDataGrid-root': {
      '--DataGrid-containerBackground': solid,
      '--DataGrid-pinnedBackground': solid
    },
    '.MuiButton-containedPrimary:hover': {
      filter: 'brightness(1.08)'
    }
  }
}

const neumorphismStyles = () => ({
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

const terminalStyles = isLightMode => ({
  [MONO_TARGETS]: {
    fontFamily: '"JetBrains Mono", "Fira Code", "Consolas", monospace !important'
  },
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
    '.MuiButton-containedPrimary:hover': {
      boxShadow: `0 0 15px ${glow(0.4)} !important`
    }
  })
})

const cyberpunkStyles = isLightMode => {
  const line = glow(isLightMode ? 0.3 : 0.35)

  return {
    [HEADER]: {
      borderBottom: `1px solid ${line} !important`,
      ...(!isLightMode && { boxShadow: `0 0 20px ${glow(0.18)} !important` })
    },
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
      '.MuiButton-containedPrimary': {
        boxShadow: `0 0 15px ${glow(0.4)} !important`,
        '&:hover': { boxShadow: `0 0 25px ${glow(0.6)} !important` }
      },
      '.MuiOutlinedInput-root.Mui-focused .MuiOutlinedInput-notchedOutline': {
        boxShadow: `0 0 10px ${glow(0.3)}`
      }
    })
  }
}

const proxmoxClassicStyles = () => ({
  [NAV_LABEL]: {
    textTransform: 'uppercase !important',
    fontSize: '11px !important',
    fontWeight: '600 !important'
  }
})

const minimalStyles = () => ({
  [THEMED_CARD]: {
    boxShadow: 'none !important'
  },
  '.MuiButton-containedPrimary, .MuiButton-containedPrimary:hover': {
    boxShadow: 'none !important'
  },
  [OVERLAYS]: {
    border: `1px solid ${DIVIDER} !important`,
    boxShadow: '0 2px 8px rgba(0, 0, 0, 0.15) !important'
  }
})

const highContrastStyles = () => ({
  [HEADER]: {
    borderBottom: `2px solid ${TEXT} !important`
  },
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
  'a, .MuiLink-root': {
    textDecoration: 'underline !important'
  },
  '*:focus-visible': {
    outline: `3px solid ${ACCENT} !important`,
    outlineOffset: '2px !important'
  }
})

// Generate global CSS based on theme. Colours come from the palette (see
// configs/globalThemeTokens.ts); this only carries shapes and the effects that
// make a theme what it is.
const getGlobalThemeStyles = (globalTheme, mode, customBorderRadius, blurIntensity, fontSize, uiScale) => {
  const themeStyles = globalTheme.styles
  const cssOverrides = globalTheme.cssOverrides?.[mode] || {}
  const tokens = getThemeTokens(globalTheme.id)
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
  const baseFontSize = fontSize || 14
  const scale = (uiScale || 100) / 100

  const isLightMode = mode === 'light'

  // Font families par thème
  const themeFonts = {
    proxmoxClassic: '"Lato", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif',
    terminal: '"JetBrains Mono", "Fira Code", "Consolas", "Monaco", monospace',
    cyberpunk: '"Orbitron", "Rajdhani", "Share Tech", "Segoe UI", sans-serif',
    nord: '"Inter", "Nunito Sans", "Segoe UI", -apple-system, sans-serif',
    dracula: '"Fira Sans", "Source Sans Pro", "Segoe UI", sans-serif',
    oneDark: '"Source Sans Pro", "Segoe UI", -apple-system, sans-serif',
    glassmorphism: '"SF Pro Display", "Inter", "Segoe UI", -apple-system, sans-serif',
    neumorphism: '"Poppins", "Inter", "Segoe UI", sans-serif'
  }

  const themeFont = themeFonts[globalTheme.id]

  const themeEffects = {
    glassmorphism: () => glassStyles(isLightMode, effectiveBlur, tokens?.[mode]),
    neumorphism: neumorphismStyles,
    terminal: () => terminalStyles(isLightMode),
    cyberpunk: () => cyberpunkStyles(isLightMode),
    proxmoxClassic: proxmoxClassicStyles,
    minimal: minimalStyles,
    highContrast: highContrastStyles
  }[globalTheme.id]

  const base = {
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

    // Apply theme font globally
    ...(themeFont && {
      'body, .MuiTypography-root, .MuiButton-root, .MuiInputBase-root, .MuiMenuItem-root': {
        fontFamily: `${themeFont} !important`
      }
    }),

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

    // Apply input styles
    '.MuiOutlinedInput-root, .MuiFilledInput-root': {
      borderRadius: 'var(--proxcenter-input-radius) !important',
      transition: `all var(--proxcenter-transition-duration) var(--proxcenter-transition-easing) !important`,
      ...(themeStyles.input.boxShadow && !isLightMode && {
        boxShadow: themeStyles.input.boxShadow
      }),
      ...(themeStyles.input.backdropFilter && {
        backdropFilter: themeStyles.input.backdropFilter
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

    // Apply font override for terminal theme
    ...(globalTheme.fontOverride && {
      'body, .MuiTypography-root': {
        fontFamily: `${globalTheme.fontOverride.body} !important`
      },
      'h1, h2, h3, h4, h5, h6, .MuiTypography-h1, .MuiTypography-h2, .MuiTypography-h3, .MuiTypography-h4, .MuiTypography-h5, .MuiTypography-h6': {
        fontFamily: `${globalTheme.fontOverride.heading} !important`
      }
    }),

  }

  if (tokens) {
    // The modal backdrop of the dark scheme is tinted with the ProxCenter purple in globals.css
    base['html[data-dark]'] = { '--backdrop-color': `rgb(${colorChannel(tokens.dark.bg)} / 0.6)` }
  }

  const navAccentBar = themesWithNavAccentBar.includes(globalTheme.id)
    ? { [NAV_ACTIVE]: { borderLeft: `3px solid ${ACCENT} !important` } }
    : {}

  // Deep merge: an effect refines a selector of the base, it does not replace it
  return deepmerge(deepmerge(base, navAccentBar), themeEffects ? themeEffects() : {})
}

const CustomThemeProvider = props => {
  // Props
  const { children, direction, systemMode } = props

  // Vars
  const isServer = typeof window === 'undefined'
  let currentMode

  // Hooks
  const { settings } = useSettings()
  const { branding } = useBranding()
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
        '.MuiAlert-standardInfo': {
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

    const coreTheme = deepmerge(
      deepmerge(defaultCoreTheme(settings, currentMode, direction), themedPalette ? { ...newTheme, colorSchemes: {} } : newTheme),
      themedPalette || {}
    )

    return createTheme(coreTheme)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.primaryColor, branding.primaryColor, settings.skin, settings.globalTheme, settings.lightBackground, settings.customBorderRadius, settings.blurIntensity, settings.density, currentMode, lightBg])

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
        forceThemeRerender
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
