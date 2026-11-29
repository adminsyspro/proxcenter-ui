/**
 * Personality of the global themes, beyond their colours: typography, density,
 * how a selected tab or menu item looks, tables, a background texture and the
 * hover feedback. components/theme/index.jsx turns them into styles.
 *
 * Every font named here is served with the application (see app/layout.tsx).
 * The ProxCenter theme ('default') has no signature: it keeps the core look.
 */

export type TabStyle = 'underline' | 'pill' | 'editor' | 'block'
export type NavSelection = 'tab' | 'pill' | 'text'
export type TableStyle = 'plain' | 'striped' | 'ruled'
export type Texture = 'grid' | 'scanlines'
export type HoverStyle = 'lift' | 'glow' | 'blur' | 'press'
export type Density = 'compact' | 'comfortable' | 'spacious'

export interface ThemeSignature {
  font: {
    body: string
    heading?: string
    headingWeight?: number
    headingTransform?: 'uppercase'
    headingLetterSpacing?: string
  }
  density?: Density
  tabs?: TabStyle
  navSelection?: NavSelection
  tables?: TableStyle
  texture?: Texture
  hover?: HoverStyle
  /** Cut corners on cards and contained buttons. */
  cutCorners?: boolean
  /** Prompt before the page title and a blinking cursor after it. */
  prompt?: boolean
  /** Pixels added to the base font size. */
  textBoost?: number
}

const SANS_FALLBACK = '"Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif'
const stack = (family: string, fallback = SANS_FALLBACK) => `"${family}", ${fallback}`

export const MONO_STACK = stack('JetBrains Mono', 'Consolas, Monaco, monospace')

/** Families every system ships: no file to serve for them. */
export const SYSTEM_FAMILIES = ['Helvetica Neue']

// The font stack of the Proxmox VE web interface (ExtJS Crisp)
const SYSTEM_PVE_STACK = '"Helvetica Neue", Helvetica, Arial, sans-serif'

const globalThemeSignatures: Record<string, ThemeSignature> = {
  glassmorphism: {
    font: { body: stack('Inter'), headingWeight: 500 },
    hover: 'blur'
  },
  neumorphism: {
    font: { body: stack('Poppins'), headingWeight: 600 },
    tabs: 'pill',
    navSelection: 'pill',
    hover: 'press'
  },
  cyberpunk: {
    font: {
      body: stack('Rajdhani'),
      heading: stack('Orbitron'),
      headingWeight: 600,
      headingTransform: 'uppercase',
      headingLetterSpacing: '0.08em'
    },
    tables: 'ruled',
    texture: 'grid',
    hover: 'glow',
    cutCorners: true
  },
  minimal: {
    font: { body: stack('Inter'), headingWeight: 500 },
    navSelection: 'text',
    tables: 'ruled'
  },
  corporate: {
    font: { body: stack('IBM Plex Sans'), headingWeight: 600 },
    density: 'compact',
    tables: 'striped'
  },
  terminal: {
    font: { body: MONO_STACK, headingWeight: 600 },
    tables: 'ruled',
    texture: 'scanlines',
    prompt: true
  },
  rounded: {
    font: { body: stack('Nunito'), headingWeight: 800 },
    density: 'spacious',
    tabs: 'pill',
    navSelection: 'pill',
    hover: 'lift'
  },
  proxmoxClassic: {
    font: { body: SYSTEM_PVE_STACK, headingWeight: 700 },
    density: 'compact',
    tabs: 'block',
    tables: 'ruled'
  },
  highContrast: {
    font: { body: stack('Atkinson Hyperlegible'), headingWeight: 700 },
    density: 'spacious',
    textBoost: 1
  },
  nord: {
    font: { body: stack('Inter'), headingWeight: 600 },
    tables: 'plain'
  },
  dracula: {
    font: { body: stack('Fira Sans'), headingWeight: 600 },
    hover: 'glow'
  },
  oneDark: {
    font: { body: stack('Source Sans 3'), headingWeight: 600 },
    tabs: 'editor'
  }
}

export const getThemeSignature = (themeId: string | undefined): ThemeSignature | undefined =>
  themeId ? globalThemeSignatures[themeId] : undefined

export default globalThemeSignatures
