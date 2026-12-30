import { describe, expect, it, vi } from 'vitest'
import { listAll } from './listAll'

describe('listAll', () => {
  it('follows the continue token page after page', async () => {
    const page = vi.fn(async (cont?: string) => (cont ? { items: [3, 4] } : { items: [1, 2], metadata: { _continue: 'next' } }))
    expect(await listAll(page)).toEqual({ items: [1, 2, 3, 4], truncated: false })
    expect(page).toHaveBeenNthCalledWith(2, 'next')
  })

  it('stops at the page limit and says the list is cut', async () => {
    const page = vi.fn(async () => ({ items: [1], metadata: { _continue: 'more' } }))
    expect(await listAll(page, 3)).toEqual({ items: [1, 1, 1], truncated: true })
    expect(page).toHaveBeenCalledTimes(3)
  })

  it('gives up on a page that never answers', async () => {
    vi.useFakeTimers()
    const p = listAll<number>(() => new Promise<{ items: number[] }>(() => {}), 10, 1000)
    const expectation = expect(p).rejects.toThrow(/deadline/)
    await vi.advanceTimersByTimeAsync(1001)
    await expectation
    vi.useRealTimers()
  })

  it('stops within an overall budget and says the list is cut', async () => {
    let now = 0
    const page = vi.fn(async () => { now += 20_000; return { items: [1], metadata: { _continue: 'more' } } })
    expect(await listAll(page, 10, 15_000, 45_000, () => now)).toEqual({ items: [1, 1, 1], truncated: true })
    expect(page).toHaveBeenCalledTimes(3)
  })
})

