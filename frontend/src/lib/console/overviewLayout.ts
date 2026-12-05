/**
 * Where each console window goes in the overview: a grid of equal cells, the
 * window scaled down into its cell (never up) with room left under it for
 * its label. Pure, so the overview and the tests share it.
 */

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** Height kept under each window for its name and the close button. */
export const OVERVIEW_LABEL_H = 28

export function overviewGrid(count: number, area: Rect, gap = 24): Rect[] {
  if (count <= 0) return []
  const cols = Math.ceil(Math.sqrt(count))
  const rows = Math.ceil(count / cols)
  const w = (area.w - gap * (cols - 1)) / cols
  const h = (area.h - gap * (rows - 1)) / rows

  return Array.from({ length: count }, (_, i) => ({
    x: area.x + (i % cols) * (w + gap),
    y: area.y + Math.floor(i / cols) * (h + gap),
    w,
    h,
  }))
}

export function fitInto(win: { w: number; h: number }, cell: Rect): { scale: number; x: number; y: number } {
  const scale = Math.max(0, Math.min(cell.w / win.w, (cell.h - OVERVIEW_LABEL_H) / win.h, 1))

  return { scale, x: cell.x + (cell.w - win.w * scale) / 2, y: cell.y }
}
