import { describe, expect, it, vi } from 'vitest'

import { startEffectLoad } from './effectLoad'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

describe('startEffectLoad', () => {
  it('runs the final step once a current load ends', async () => {
    const onError = vi.fn()
    const onSettled = vi.fn()

    startEffectLoad(async () => {}, { onError, onSettled })
    await flush()

    expect(onError).not.toHaveBeenCalled()
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('reports the error of a current load', async () => {
    const onError = vi.fn()
    const onSettled = vi.fn()
    const failure = new Error('boom')

    startEffectLoad(async () => { throw failure }, { onError, onSettled })
    await flush()

    expect(onError).toHaveBeenCalledWith(failure)
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('aborts the signal on cleanup and drops what the load does next', async () => {
    const onError = vi.fn()
    const onSettled = vi.fn()
    let seen: AbortSignal | undefined

    const cleanup = startEffectLoad(signal => {
      seen = signal

      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason))
      })
    }, { onError, onSettled })

    expect(seen?.aborted).toBe(false)
    cleanup()
    await flush()

    expect(seen?.aborted).toBe(true)
    expect(onError).not.toHaveBeenCalled()
    expect(onSettled).not.toHaveBeenCalled()
  })

  it('swallows a failed load when no handler is given', async () => {
    let seen: AbortSignal | undefined
    const unhandled = vi.fn()

    process.on('unhandledRejection', unhandled)
    const cleanup = startEffectLoad(async signal => {
      seen = signal
      throw new Error('ignored')
    })
    await flush()
    cleanup()
    process.off('unhandledRejection', unhandled)

    expect(unhandled).not.toHaveBeenCalled()
    expect(seen?.aborted).toBe(true)
  })
})
