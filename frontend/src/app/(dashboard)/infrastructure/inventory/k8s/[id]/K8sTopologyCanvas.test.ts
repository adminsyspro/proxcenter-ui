import { describe, expect, it, vi } from 'vitest'
import type { Node } from '@xyflow/react'

vi.mock('@xyflow/react/dist/style.css', () => ({}))

import { laidOutBounds } from './K8sTopologyCanvas'

describe('laidOutBounds', () => {
  it('measures frames from the sizes the layout gave them, before the browser measures them', () => {
    const frames = [
      { id: 'a', position: { x: 0, y: 0 }, data: { width: 1272, height: 882 } },
      { id: 'b', position: { x: 0, y: 922 }, data: { width: 932, height: 792 } },
    ] as Node[]
    expect(laidOutBounds(frames)).toEqual({ x: 0, y: 0, width: 1272, height: 1714 })
    expect(laidOutBounds([])).toEqual({ x: 0, y: 0, width: 0, height: 0 })
  })
})
