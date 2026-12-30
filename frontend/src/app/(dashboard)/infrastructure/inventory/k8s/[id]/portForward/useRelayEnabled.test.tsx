import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'

import { useRelayEnabled } from './useRelayEnabled'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stub(...replies: Array<{ ok: boolean; body?: unknown } | Error>) {
  const f = vi.fn(async (_url: string, _init?: RequestInit) => {
    const reply = replies.length > 1 ? replies.shift()! : replies[0]

    if (reply instanceof Error) throw reply

    return { ok: reply.ok, status: reply.ok ? 200 : 403, json: async () => reply.body }
  })

  vi.stubGlobal('fetch', f)

  return f
}

describe('useRelayEnabled', () => {
  it('says whether the relay of the cluster is on, unknown until it is read', async () => {
    const f = stub({ ok: true, body: { enabled: true } })
    const { result } = renderHook(() => useRelayEnabled('c1', false))

    expect(result.current).toBeNull()
    await waitFor(() => expect(result.current).toBe(true))
    expect(f.mock.calls[0][0]).toBe('/api/v1/k8s/clusters/c1/relay')
  })

  it('reads it again when the key changes: the relay was turned off meanwhile', async () => {
    const f = stub({ ok: true, body: { enabled: true } }, { ok: true, body: { enabled: false } })
    const { result, rerender } = renderHook(({ key }) => useRelayEnabled('c1', key), { initialProps: { key: false } })

    await waitFor(() => expect(result.current).toBe(true))
    rerender({ key: true })
    await waitFor(() => expect(result.current).toBe(false))
    expect(f).toHaveBeenCalledTimes(2)
  })

  it('stays unknown when the access cannot be read, and reads a silent answer as off', async () => {
    stub({ ok: false })
    const refused = renderHook(() => useRelayEnabled('c1', 0))

    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled())
    expect(refused.result.current).toBeNull()
    cleanup()

    stub(new Error('network'))
    const down = renderHook(() => useRelayEnabled('c1', 0))

    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled())
    expect(down.result.current).toBeNull()
    cleanup()

    stub({ ok: true, body: {} })
    const silent = renderHook(() => useRelayEnabled('c1', 0))

    await waitFor(() => expect(silent.result.current).toBe(false))
  })
})
