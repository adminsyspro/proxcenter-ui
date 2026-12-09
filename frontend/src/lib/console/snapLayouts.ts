/**
 * Where a console window lands when it is dropped while being dragged, as in
 * the desktop systems: against the left or right edge it takes that half,
 * in a corner that quarter, against the top edge the whole work area. Near
 * the top a row of layouts shows; dropped on a zone of one, the window takes
 * that zone. Pure, so the window and the tests share it.
 *
 * The work area is the part of the page the consoles may cover: right of the
 * side menu, above the task bar.
 */

import type { Rect } from './overviewLayout'

export type { Rect }

/** A zone of a layout, as fractions of the work area. */
export type Zone = Rect

export const SNAP_LAYOUTS: Zone[][] = [
  // Two halves.
  [{ x: 0, y: 0, w: 1 / 2, h: 1 }, { x: 1 / 2, y: 0, w: 1 / 2, h: 1 }],
  // Three columns.
  [{ x: 0, y: 0, w: 1 / 3, h: 1 }, { x: 1 / 3, y: 0, w: 1 / 3, h: 1 }, { x: 2 / 3, y: 0, w: 1 / 3, h: 1 }],
  // Two thirds and one third.
  [{ x: 0, y: 0, w: 2 / 3, h: 1 }, { x: 2 / 3, y: 0, w: 1 / 3, h: 1 }],
  // Four quarters.
  [
    { x: 0, y: 0, w: 1 / 2, h: 1 / 2 }, { x: 1 / 2, y: 0, w: 1 / 2, h: 1 / 2 },
    { x: 0, y: 1 / 2, w: 1 / 2, h: 1 / 2 }, { x: 1 / 2, y: 1 / 2, w: 1 / 2, h: 1 / 2 },
  ],
  // One half and two quarters.
  [{ x: 0, y: 0, w: 1 / 2, h: 1 }, { x: 1 / 2, y: 0, w: 1 / 2, h: 1 / 2 }, { x: 1 / 2, y: 1 / 2, w: 1 / 2, h: 1 / 2 }],
]

/** How close to an edge of the work area the pointer snaps the window. */
const EDGE = 12
/** How far from a corner, along the side edge, the pointer takes a quarter. */
const CORNER = 120
/** The row of layouts: one cell per layout, centered at the top. */
export const FLYOUT_CELL = { w: 88, h: 56 }
const FLYOUT_GAP = 12
const FLYOUT_TOP = 12
/** The layouts show while the pointer is this close to the top. */
const FLYOUT_TRIGGER = FLYOUT_TOP + FLYOUT_CELL.h + 24

export interface SnapHit {
  /** The row of layouts is shown. */
  flyout: boolean
  /** Where the window would land, null if nowhere. */
  target: Rect | null
  /** Dropped here, the window is maximized. */
  maximize?: boolean
  /** The layout and zone under the pointer, in the row of layouts. */
  layout?: number
  zone?: number
}

/** A zone in pixels, edges rounded so that neighbouring zones touch. */
export function zoneRect(z: Zone, area: Rect): Rect {
  const x0 = area.x + Math.round(z.x * area.w)
  const x1 = area.x + Math.round((z.x + z.w) * area.w)
  const y0 = area.y + Math.round(z.y * area.h)
  const y1 = area.y + Math.round((z.y + z.h) * area.h)

  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/** The cell of each layout in the row shown at the top of the work area. */
export function flyoutCells(area: Rect): Rect[] {
  const n = SNAP_LAYOUTS.length
  const width = n * FLYOUT_CELL.w + (n - 1) * FLYOUT_GAP
  const left = Math.round(area.x + area.w / 2 - width / 2)

  return SNAP_LAYOUTS.map((_, i) => ({ x: left + i * (FLYOUT_CELL.w + FLYOUT_GAP), y: area.y + FLYOUT_TOP, ...FLYOUT_CELL }))
}

const inside = (p: { x: number; y: number }, r: Rect) => p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h

/** Where a window dragged with the pointer at p would land: null in the open. */
export function snapTarget(p: { x: number; y: number }, area: Rect): SnapHit | null {
  const flyout = p.y <= area.y + FLYOUT_TRIGGER

  if (flyout) {
    const cells = flyoutCells(area)
    const layout = cells.findIndex(c => inside(p, c))

    if (layout >= 0) {
      const c = cells[layout]
      const f = { x: (p.x - c.x) / c.w, y: (p.y - c.y) / c.h }
      const zone = SNAP_LAYOUTS[layout].findIndex(z => inside(f, z))

      if (zone >= 0) return { flyout, layout, zone, target: zoneRect(SNAP_LAYOUTS[layout][zone], area) }
    }
  }

  const left = p.x <= area.x + EDGE
  const right = p.x >= area.x + area.w - EDGE

  if (left || right) {
    const x = left ? 0 : 1 / 2
    let zone: Zone = { x, y: 0, w: 1 / 2, h: 1 }

    if (p.y <= area.y + CORNER) zone = { x, y: 0, w: 1 / 2, h: 1 / 2 }
    else if (p.y >= area.y + area.h - CORNER) zone = { x, y: 1 / 2, w: 1 / 2, h: 1 / 2 }

    return { flyout, target: zoneRect(zone, area) }
  }

  if (p.y <= area.y + EDGE) return { flyout, maximize: true, target: area }

  return flyout ? { flyout, target: null } : null
}
