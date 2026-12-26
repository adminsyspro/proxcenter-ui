import { describe, it, expect } from 'vitest'
import { heldBytes, valueCounter } from './jsonValues'

const count = (...chunks: string[]) => { const c = valueCounter(); return chunks.reduce((n, s) => n + c(Buffer.from(s)), 0) }

describe('valueCounter', () => {
  it('counts the objects, the lists and the items after the first', () => {
    expect(count('{"a":[1,2,{}],"b":3}')).toBe(6)
  })
  it('skips what is inside a text, quotes escaped, across pieces', () => {
    expect(count('{"a":"x,[{', '\\', '",{,"', ',"b":1}')).toBe(2)
  })
})

describe('heldBytes', () => {
  it('weighs an empty object far more than its two characters', () => {
    expect(heldBytes(Array.from({ length: 1000 }, () => ({})), Infinity)).toBeGreaterThan(56_000)
  })

  it('weighs the text and the names', () => {
    expect(heldBytes('a'.repeat(1000), Infinity)).toBeGreaterThanOrEqual(1000)
    expect(heldBytes({ ['k'.repeat(1000)]: 1 }, Infinity)).toBeGreaterThanOrEqual(1000)
  })

  it('stops once past the limit', () => {
    let read = 0
    const list = Array.from({ length: 1000 }, () => ({ get x() { read++; return 1 } }))
    expect(heldBytes(list, 500)).toBeGreaterThan(500)
    expect(read).toBeLessThan(20)
  })

  it('reads a very deep value', () => {
    let v: unknown = 1
    for (let i = 0; i < 100_000; i++) v = [v]
    expect(heldBytes(v, Infinity)).toBeGreaterThan(100_000)
  })
})
