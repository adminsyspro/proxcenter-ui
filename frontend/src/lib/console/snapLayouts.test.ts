import { describe, expect, it } from 'vitest'

import { SNAP_LAYOUTS, flyoutCells, snapTarget, zoneRect } from './snapLayouts'

// The work area: right of a 68 px side menu, above a 39 px task bar, on a 1920 x 1080 screen.
const area = { x: 68, y: 0, w: 1852, h: 1041 }
const at = (x: number, y: number) => snapTarget({ x, y }, area)

describe('snap layouts', () => {
  it('a window dragged to the left edge takes the left half', () => {
    expect(at(70, 500)?.target).toEqual({ x: 68, y: 0, w: 926, h: 1041 })
  })

  it('a window dragged to the right edge takes the right half', () => {
    expect(at(1919, 500)?.target).toEqual({ x: 994, y: 0, w: 926, h: 1041 })
  })

  it('a window dragged into a corner takes that quarter', () => {
    expect(at(1919, 60)?.target).toEqual({ x: 994, y: 0, w: 926, h: 521 })
    expect(at(70, 1030)?.target).toEqual({ x: 68, y: 521, w: 926, h: 520 })
  })

  it('a window dragged to the top edge, off the layouts, is maximized', () => {
    expect(at(300, 2)).toMatchObject({ maximize: true, target: area })
  })

  it('the middle of the screen snaps nothing and shows no layouts', () => {
    expect(at(900, 500)).toBeNull()
  })

  it('the layouts show near the top of the screen', () => {
    expect(at(300, 60)).toMatchObject({ flyout: true, target: null })
  })

  it('dropping on a zone of a layout takes that zone', () => {
    const halves = flyoutCells(area)[0]
    const hit = at(halves.x + halves.w * 0.75, halves.y + halves.h / 2)

    expect(hit).toMatchObject({ flyout: true, layout: 0, zone: 1 })
    expect(hit?.target).toEqual({ x: 994, y: 0, w: 926, h: 1041 })
  })

  it('every layout covers its whole cell with no gap', () => {
    for (const zones of SNAP_LAYOUTS) {
      const covered = zones.reduce((sum, z) => sum + z.w * z.h, 0)

      expect(covered).toBeCloseTo(1, 5)
    }
  })

  it('zoneRect rounds to whole pixels and keeps the zones adjacent', () => {
    const [left, right] = SNAP_LAYOUTS[1].slice(0, 2).map(z => zoneRect(z, area))

    expect(left.x + left.w).toBe(right.x)
  })

  it('the layouts are centered at the top of the work area', () => {
    const cells = flyoutCells(area)
    const first = cells[0]
    const last = cells[cells.length - 1]

    expect(Math.round((first.x + last.x + last.w) / 2)).toBe(area.x + area.w / 2)
    expect(first.y).toBeGreaterThan(area.y)
  })
})
