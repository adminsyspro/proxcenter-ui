/**
 * Colour tokens of the global themes, one set per theme and per mode.
 *
 * They are injected into the MUI palette (see lib/theme/globalThemePalette.ts),
 * so every component that reads the palette (background.paper, divider,
 * text.*, primary, alpha(theme.palette...)) follows the theme. The class
 * overrides of components/theme/index.jsx only carry the effects of a theme
 * (glass, neumorphic shadows, glows, borders), never its colours.
 *
 * The ProxCenter theme ('default') has no tokens: it keeps the core palette.
 */

export interface ThemeModeTokens {
  /** Page background (background.default, body, sidebar). */
  bg: string
  /** Surfaces: cards, dialogs, menus, panels (background.paper). */
  paper: string
  /** Secondary surface: table headers, chat, grey blocks. */
  paperAlt: string
  /** Raised surface: tooltips, avatars, sliders track. */
  raised: string
  /** "r g b" channels of the main text colour; text, divider and action derive from it. */
  textChannel: string
  /** Opaque surface for sticky or pinned areas when `paper` is translucent. */
  paperSolid?: string
  divider?: string
  textPrimary?: string
  textSecondary?: string
  success?: string
  error?: string
  warning?: string
  info?: string
}

export interface ThemeTokens {
  dark: ThemeModeTokens
  light: ThemeModeTokens
  /** Gap in px between side by side panels (Settings menu and content). */
  panelGap?: number
}

const globalThemeTokens: Record<string, ThemeTokens> = {
  glassmorphism: {
    panelGap: 16,
    dark: {
      bg: '#0e0f15',
      paper: 'rgba(30, 32, 42, 0.55)',
      paperSolid: '#1a1b23',
      paperAlt: 'rgba(255, 255, 255, 0.04)',
      raised: '#2a2c37',
      textChannel: '234 235 242',
      divider: 'rgba(255, 255, 255, 0.1)'
    },
    light: {
      bg: '#eef0f4',
      paper: 'rgba(255, 255, 255, 0.55)',
      paperSolid: '#f6f7f9',
      paperAlt: 'rgba(255, 255, 255, 0.45)',
      raised: '#ffffff',
      textChannel: '26 32 54',
      divider: 'rgba(26, 32, 54, 0.1)'
    }
  },
  neumorphism: {
    panelGap: 16,
    dark: {
      bg: '#2a2d3a',
      paper: '#2a2d3a',
      paperAlt: '#262935',
      raised: '#343846',
      textChannel: '214 218 228'
    },
    light: {
      bg: '#e0e5ec',
      paper: '#e0e5ec',
      paperAlt: '#d8dde5',
      raised: '#eef1f5',
      textChannel: '45 52 54'
    }
  },
  cyberpunk: {
    dark: {
      bg: '#08080f',
      paper: '#11111d',
      paperAlt: '#181828',
      raised: '#22223a',
      textChannel: '225 230 255',
      success: '#00f0c8',
      error: '#ff3860',
      warning: '#ffd000',
      info: '#00e5ff'
    },
    light: {
      bg: '#f2f0fb',
      paper: '#ffffff',
      paperAlt: '#f6f3ff',
      raised: '#ece8fb',
      textChannel: '34 22 64',
      info: '#007f99'
    }
  },
  minimal: {
    dark: {
      bg: '#121212',
      paper: '#1c1c1c',
      paperAlt: '#181818',
      raised: '#2a2a2a',
      textChannel: '228 228 228'
    },
    light: {
      bg: '#fafafa',
      paper: '#ffffff',
      paperAlt: '#f5f5f5',
      raised: '#ffffff',
      textChannel: '38 38 38'
    }
  },
  corporate: {
    dark: {
      bg: '#1a202c',
      paper: '#2d3748',
      paperAlt: '#283141',
      raised: '#4a5568',
      textChannel: '226 232 240',
      success: '#68d391',
      error: '#fc8181',
      warning: '#ecc94b',
      info: '#63b3ed'
    },
    light: {
      bg: '#f7fafc',
      paper: '#ffffff',
      paperAlt: '#edf2f7',
      raised: '#ffffff',
      textChannel: '45 55 72',
      success: '#276749',
      error: '#c53030',
      warning: '#975a16',
      info: '#2b6cb0'
    }
  },
  terminal: {
    dark: {
      bg: '#0d1117',
      paper: '#161b22',
      paperAlt: '#1c2128',
      raised: '#21262d',
      textChannel: '0 255 0',
      divider: '#30363d',
      success: '#3fb950',
      error: '#ff5555',
      warning: '#ffa500',
      info: '#00d7ff'
    },
    light: {
      bg: '#f6f8fa',
      paper: '#ffffff',
      paperAlt: '#eef1f4',
      raised: '#ffffff',
      textChannel: '10 100 30',
      divider: '#d0d7de',
      success: '#1a7f37',
      error: '#cf222e',
      warning: '#9a6700',
      info: '#0969da'
    }
  },
  rounded: {
    panelGap: 16,
    dark: {
      bg: '#1a1520',
      paper: '#251e2b',
      paperAlt: '#201a26',
      raised: '#2d2535',
      textChannel: '240 230 255',
      success: '#34d399',
      error: '#f87171',
      warning: '#fbbf24',
      info: '#60a5fa'
    },
    light: {
      bg: '#fef8f0',
      paper: '#ffffff',
      paperAlt: '#fef3e0',
      raised: '#ffffff',
      textChannel: '61 40 21',
      success: '#047857',
      error: '#dc2626',
      warning: '#b45309',
      info: '#2563eb'
    }
  },
  // Proxmox VE: the Crisp theme in light, the Proxmox Dark theme in dark
  proxmoxClassic: {
    dark: {
      bg: '#1b1b1b',
      paper: '#262626',
      paperAlt: '#2f2f2f',
      raised: '#3a3a3a',
      textChannel: '242 242 242',
      divider: '#454545'
    },
    light: {
      bg: '#f0f0f0',
      paper: '#ffffff',
      paperAlt: '#f5f5f5',
      raised: '#ffffff',
      textChannel: '64 64 64',
      divider: '#cfcfcf'
    }
  },
  highContrast: {
    dark: {
      bg: '#000000',
      paper: '#000000',
      paperAlt: '#111111',
      raised: '#1a1a1a',
      textChannel: '255 255 255',
      textPrimary: '#ffffff',
      textSecondary: '#e6e6e6',
      divider: 'rgba(255, 255, 255, 0.7)',
      success: '#00ff00',
      error: '#ff5c5c',
      warning: '#ffff00',
      info: '#00ffff'
    },
    light: {
      bg: '#ffffff',
      paper: '#ffffff',
      paperAlt: '#f0f0f0',
      raised: '#ffffff',
      textChannel: '0 0 0',
      textPrimary: '#000000',
      textSecondary: '#1a1a1a',
      divider: 'rgba(0, 0, 0, 0.7)',
      success: '#006400',
      error: '#b00000',
      warning: '#7a5c00',
      info: '#0000cc'
    }
  },
  nord: {
    dark: {
      bg: '#2e3440',
      paper: '#3b4252',
      paperAlt: '#434c5e',
      raised: '#4c566a',
      textChannel: '236 239 244',
      success: '#a3be8c',
      error: '#bf616a',
      warning: '#ebcb8b',
      info: '#81a1c1'
    },
    light: {
      bg: '#e5e9f0',
      paper: '#eceff4',
      paperAlt: '#d8dee9',
      raised: '#f5f7fa',
      textChannel: '46 52 64',
      success: '#5a7d48',
      error: '#bf616a',
      warning: '#b07d2b',
      info: '#5e81ac'
    }
  },
  dracula: {
    dark: {
      bg: '#21222c',
      paper: '#282a36',
      paperAlt: '#343746',
      raised: '#44475a',
      textChannel: '248 248 242',
      success: '#50fa7b',
      error: '#ff5555',
      warning: '#ffb86c',
      info: '#8be9fd'
    },
    light: {
      bg: '#efeee8',
      paper: '#f8f8f2',
      paperAlt: '#e8e8e2',
      raised: '#ffffff',
      textChannel: '40 42 54',
      success: '#2e9e55',
      error: '#d63c3c',
      warning: '#b86e1a',
      info: '#2f8fa3'
    }
  },
  oneDark: {
    dark: {
      bg: '#21252b',
      paper: '#282c34',
      paperAlt: '#2c313a',
      raised: '#3e4451',
      textChannel: '171 178 191',
      success: '#98c379',
      error: '#e06c75',
      warning: '#e5c07b',
      info: '#56b6c2'
    },
    light: {
      bg: '#eaeaeb',
      paper: '#fafafa',
      paperAlt: '#f0f0f0',
      raised: '#ffffff',
      textChannel: '56 58 66',
      success: '#50a14f',
      error: '#e45649',
      warning: '#c18401',
      info: '#0184bc'
    }
  }
}

export const getThemeTokens = (themeId: string | undefined): ThemeTokens | undefined =>
  themeId ? globalThemeTokens[themeId] : undefined

export default globalThemeTokens
