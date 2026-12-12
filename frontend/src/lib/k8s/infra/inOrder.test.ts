import { describe, expect, it } from 'vitest'
import { inOrder } from './inOrder'

describe('inOrder', () => {
  it('runs one item at a time and keeps the order of the results', async () => {
    const log: string[] = []
    const out = await inOrder([30, 0, 10], async (ms, i) => {
      log.push(`start ${i}`)
      await new Promise(r => setTimeout(r, ms))
      log.push(`end ${i}`)
      return ms * 2
    })
    expect(log).toEqual(['start 0', 'end 0', 'start 1', 'end 1', 'start 2', 'end 2'])
    expect(out).toEqual([60, 0, 20])
  })
  it('stops at the first failure', async () => {
    const seen: number[] = []
    await expect(inOrder([1, 2, 3], async n => {
      seen.push(n)
      if (n === 2) throw new Error('refused')
      return n
    })).rejects.toThrow('refused')
    expect(seen).toEqual([1, 2])
  })
  it('gives nothing for no items', async () => {
    expect(await inOrder([], async () => 1)).toEqual([])
  })
})
