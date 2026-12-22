import type { CSSProperties } from 'react'
import type { ColorMode } from '@xyflow/react'

type FlowVariables = Record<`--xy-${string}`, string>

/**
 * What every React Flow canvas takes to follow the theme of the app. React Flow 13 reads the theme from a `data-theme`
 * attribute or a `dark` class, which this app does not set (MUI has its own attribute), and would fall back on the
 * colour scheme of the operating system. Three of its defaults are replaced: in dark, an opaque black canvas, where the
 * page has to show through, and links too dark to be read on it; in light, black zoom icons instead of the text colour.
 */
export function flowTheme(mode: ColorMode): { forceColorMode: ColorMode; style: CSSProperties } {
  const text = 'var(--mui-palette-text-primary)'
  const icons: FlowVariables = mode === 'light' ? { '--xy-controls-button-color': text, '--xy-controls-button-color-hover': text } : {}
  const style: CSSProperties & FlowVariables = { '--xy-background-color': 'transparent', '--xy-edge-stroke': '#b1b1b7', ...icons }
  return { forceColorMode: mode, style }
}

/**
 * How long an automatic move of the view is animated: not at all while its canvas has no size (hidden, or not laid out
 * yet). The animation then goes through NaN positions, on which the mini-map of React Flow 13 renders without end and
 * takes the page down.
 */
export function moveDuration(canvas: Element | null, ms: number): number {
  const box = canvas?.getBoundingClientRect()
  return box && (box.width > 0 || box.height > 0) ? ms : 0
}
