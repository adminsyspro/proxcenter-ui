'use client'

import { cloneElement, useEffect, useLayoutEffect, useRef } from 'react'
import type { ReactElement } from 'react'
import { createPortal } from 'react-dom'

// A chart tooltip drawn inside a widget is cut by the widget's own overflow
// (its card or scroll area), so a tall tooltip near the bottom of a short
// sparkline loses its last lines. Recharts still places the tooltip: a hidden
// copy stays in its box, which keeps its size measurements and edge flipping,
// and the visible copy is drawn at the same spot in a fixed layer on the page.

interface FloatingTooltipProps {
  /** The tooltip content, cloned with the props Recharts injects. */
  children: ReactElement<Record<string, unknown>>
  [rechartsProp: string]: unknown
}

const TOOLTIP_Z_INDEX = 1500

/** Puts the visible layer where Recharts put the hidden copy, or hides it. */
function place(anchor: HTMLElement | null, layer: HTMLElement | null) {
  if (!layer) return
  const box = anchor?.getBoundingClientRect()
  const shown = !!box && box.width > 0 && box.height > 0

  layer.style.display = shown ? 'block' : 'none'

  if (box && shown) {
    layer.style.left = `${box.left}px`
    layer.style.top = `${box.top}px`
  }
}

export default function FloatingTooltip({ children, ...rechartsProps }: FloatingTooltipProps) {
  const anchorRef = useRef<HTMLDivElement>(null)
  const layerRef = useRef<HTMLDivElement>(null)
  const content = cloneElement(children, rechartsProps)

  // Recharts re-renders the content on every pointer move: follow it.
  useLayoutEffect(() => {
    place(anchorRef.current, layerRef.current)
  })

  // The page can scroll under a still pointer: keep the tooltip on its chart.
  useEffect(() => {
    const onScroll = () => {
      if (layerRef.current?.style.display === 'block') place(anchorRef.current, layerRef.current)
    }

    window.addEventListener('scroll', onScroll, true)

    return () => window.removeEventListener('scroll', onScroll, true)
  }, [])

  return (
    <>
      <div ref={anchorRef} style={{ visibility: 'hidden' }}>{content}</div>
      {typeof document !== 'undefined' && createPortal(
        <div ref={layerRef} data-floating-tooltip style={{ display: 'none', position: 'fixed', zIndex: TOOLTIP_Z_INDEX, pointerEvents: 'none' }}>
          {content}
        </div>,
        document.body,
      )}
    </>
  )
}
