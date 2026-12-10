import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ResourceListItem } from '@/lib/k8s/types'
import { usePodShells } from './usePodShells'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const pod = (name: string, phase = 'Running'): ResourceListItem => ({ kind: 'Pod', namespace: 'web', name, uid: name, createdAt: '', summary: { phase, containers: 'app' } })

describe('usePodShells', () => {
  it('asks once for the running pods shown, and again only when they change', async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ shells: { 'web/a/app': 'none' } }) }))
    vi.stubGlobal('fetch', f)
    const { result, rerender } = renderHook(({ items }) => usePodShells('c1', true, items), { initialProps: { items: [pod('a'), pod('b', 'Pending')] } })
    await waitFor(() => expect(result.current).toEqual({ 'web/a/app': 'none' }))
    expect(f).toHaveBeenCalledTimes(1)
    expect((f.mock.calls[0] as any[])[0]).toBe('/api/v1/k8s/clusters/c1/shells')
    expect(JSON.parse(String((f.mock.calls[0] as any[])[1].body))).toEqual({ pods: [{ namespace: 'web', pod: 'a' }] })
    rerender({ items: [pod('a'), pod('b', 'Pending')] })
    rerender({ items: [pod('a')] })
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('asks nothing without the right to open a pod', () => {
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    renderHook(() => usePodShells('c1', false, [pod('a')]))
    expect(f).not.toHaveBeenCalled()
  })
})
