import { describe, expect, it } from 'vitest'

import { OVERVIEW_LABEL_H, fitInto, overviewGrid } from './overviewLayout'

const area = { x: 0, y: 0, w: 1000, h: 600 }

describe('overview layout', () => {
  it('gives a single console the whole area', () => {
    expect(overviewGrid(1, area)).toEqual([{ x: 0, y: 0, w: 1000, h: 600 }])
  })

  it('lays five consoles out on three columns and two rows', () => {
    const cells = overviewGrid(5, area)

    expect(cells).toHaveLength(5)
    expect(new Set(cells.map(c => c.x)).size).toBe(3)
    expect(new Set(cells.map(c => c.y)).size).toBe(2)
    // Equal cells, the gaps (24 by default) between them, inside the area.
    expect(cells[0]).toEqual({ x: 0, y: 0, w: (1000 - 48) / 3, h: (600 - 24) / 2 })
    expect(cells[4].x + cells[4].w).toBeLessThanOrEqual(1000)
  })

  it('has no cell for no console', () => {
    expect(overviewGrid(0, area)).toEqual([])
  })

  it('scales a window down into its cell, leaving room for its label', () => {
    const fit = fitInto({ w: 1024, h: 680 }, { x: 0, y: 0, w: 512, h: 400 })

    expect(fit.scale).toBe(0.5)
    expect(fit.x).toBe(0)
    expect(fit.y).toBe(0)
    expect(680 * fit.scale + OVERVIEW_LABEL_H).toBeLessThanOrEqual(400)
  })

  it('centers a narrow window and never enlarges a small one', () => {
    const fit = fitInto({ w: 200, h: 100 }, { x: 100, y: 50, w: 600, h: 400 })

    expect(fit.scale).toBe(1)
    expect(fit.x).toBe(100 + (600 - 200) / 2)
    expect(fit.y).toBe(50)
  })
})
