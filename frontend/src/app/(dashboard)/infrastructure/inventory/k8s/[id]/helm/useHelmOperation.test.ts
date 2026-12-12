// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useHelmOperation } from './useHelmOperation'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const OP = '/api/v1/k8s/clusters/c1/helm/operations/op1'
type Answer = { status?: number; body: unknown }
function stub(answers: (Answer | Error)[]) {
  let i = 0
  const fetchMock = vi.fn(async () => {
    const a = answers[Math.min(i++, answers.length - 1)]
    if (a instanceof Error) throw a
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

describe('useHelmOperation', () => {
  it('stays idle without an operation', () => {
    const f = stub([{ body: {} }])
    const { result } = renderHook(() => useHelmOperation('c1', null))
    expect(result.current.status).toBe('idle')
    expect(f).not.toHaveBeenCalled()
  })

  it('follows queued, running, then succeeded, every 2 s, and stops', async () => {
    vi.useFakeTimers()
    const f = stub([
      { body: { id: 'op1', status: 'queued' } },
      { body: { id: 'op1', status: 'running' } },
      { body: { id: 'op1', status: 'succeeded' } },
    ])
    const { result } = renderHook(() => useHelmOperation('c1', 'op1'))
    await tick(0)
    expect(f).toHaveBeenCalledWith(OP, expect.anything())
    expect(result.current.status).toBe('queued')
    await tick(1_999)
    expect(f).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(result.current.status).toBe('running')
    await tick(2_000)
    expect(result.current.status).toBe('succeeded')
    await tick(10_000)
    expect(f).toHaveBeenCalledTimes(3)
  })

  it('hands over Helm\'s message of a failure', async () => {
    vi.useFakeTimers()
    stub([{ body: { id: 'op1', status: 'failed', error: 'timed out waiting for the condition' } }])
    const { result } = renderHook(() => useHelmOperation('c1', 'op1'))
    await tick(0)
    expect(result.current).toEqual({ status: 'failed', error: 'timed out waiting for the condition' })
  })

  it('reports a 404 of the operation as lost and stops asking', async () => {
    vi.useFakeTimers()
    const f = stub([{ body: { id: 'op1', status: 'running' } }, { status: 404, body: { error: 'not_found' } }])
    const { result } = renderHook(() => useHelmOperation('c1', 'op1'))
    await tick(0)
    await tick(2_000)
    expect(result.current.status).toBe('lost')
    await tick(10_000)
    expect(f).toHaveBeenCalledTimes(2)
  })

  it('keeps asking through a network error or a 502', async () => {
    vi.useFakeTimers()
    stub([new Error('offline'), { status: 502, body: { error: 'orchestrator_unavailable' } }, { body: { id: 'op1', status: 'succeeded' } }])
    const { result } = renderHook(() => useHelmOperation('c1', 'op1'))
    await tick(0)
    await tick(2_000)
    expect(result.current.status).toBe('queued')
    await tick(2_000)
    expect(result.current.status).toBe('succeeded')
  })

  it('stops asking once unmounted', async () => {
    vi.useFakeTimers()
    const f = stub([{ body: { id: 'op1', status: 'running' } }])
    const { unmount } = renderHook(() => useHelmOperation('c1', 'op1'))
    await tick(0)
    unmount()
    await tick(10_000)
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('starts over for a new operation', async () => {
    vi.useFakeTimers()
    stub([{ body: { status: 'failed', error: 'x' } }, { body: { status: 'running' } }])
    const { result, rerender } = renderHook(({ id }) => useHelmOperation('c1', id), { initialProps: { id: 'op1' as string | null } })
    await tick(0)
    expect(result.current.status).toBe('failed')
    rerender({ id: 'op2' })
    expect(result.current.status).toBe('queued')
    await tick(0)
    expect(result.current.status).toBe('running')
  })
})
