import { describe, expect, it } from 'vitest'

import { byCodeUnit } from './codeUnitOrder'

describe('byCodeUnit', () => {
  it('orders strings as Array.prototype.sort does by default: by UTF-16 code unit, upper case first', () => {
    const words = ['b', 'a-2', 'A', 'a10', 'a2', 'a', '_x']
    expect([...words].sort(byCodeUnit)).toEqual([...words].sort())
    expect([...words].sort(byCodeUnit)).toEqual(['A', '_x', 'a', 'a-2', 'a10', 'a2', 'b'])
  })
  it('answers 0 for equal strings', () => {
    expect(byCodeUnit('same', 'same')).toBe(0)
  })
})
