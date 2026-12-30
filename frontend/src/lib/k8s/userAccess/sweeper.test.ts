import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./service', () => ({ syncEvery: vi.fn(async () => ({ checked: 0, failed: 0 })) }))

import { startUserAccessSweeper, USER_ACCESS_SWEEP_INTERVAL_MS } from './sweeper'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('the periodic check of the personal kubectl accesses', () => {
  it('runs every two minutes, never two at once, and stops', async () => {
    expect(USER_ACCESS_SWEEP_INTERVAL_MS).toBe(120_000)
    let release: (v: { checked: number; failed: number }) => void = () => {}
    const sync = vi.fn(() => new Promise<{ checked: number; failed: number }>(r => { release = r }))
    const stop = startUserAccessSweeper({ intervalMs: 1000, sync })
    await vi.advanceTimersByTimeAsync(1000)
    await vi.advanceTimersByTimeAsync(1000)
    expect(sync).toHaveBeenCalledTimes(1)
    release({ checked: 1, failed: 0 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(sync).toHaveBeenCalledTimes(2)
    stop()
    stop()
    release({ checked: 1, failed: 0 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('says what could not be put in step, and survives a failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const sync = vi.fn().mockResolvedValueOnce({ checked: 3, failed: 2 }).mockRejectedValueOnce(new Error('db down')).mockResolvedValue({ checked: 0, failed: 0 })
    const stop = startUserAccessSweeper({ intervalMs: 1000, sync })
    await vi.advanceTimersByTimeAsync(1000)
    expect(warn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(error).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(sync).toHaveBeenCalledTimes(3)
    stop()
  })
})
