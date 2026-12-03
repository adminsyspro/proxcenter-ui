import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor, cleanup } from '@testing-library/react'
import { useWorkerChange } from './WorkerChange'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('useWorkerChange and the CSI driver', () => {
  it('brings the driver\'s rights in step once a worker change has finished', async () => {
    let status = 'scaling'
    const f = vi.fn(async (url: string, init?: RequestInit) => (url.endsWith('/workers') && !init?.method
      ? { ok: true, status: 200, json: async () => ({ status }) }
      : { ok: true, status: 200, json: async () => ({}) }))
    vi.stubGlobal('fetch', f)
    const onSettled = vi.fn()
    const { result } = renderHook(() => useWorkerChange('c1', onSettled))
    await waitFor(() => expect(result.current.state?.status).toBe('scaling'))
    expect(f.mock.calls.some(c => String(c[0]).endsWith('/infra/sync'))).toBe(false)
    status = 'ready'
    await result.current.reload()
    await waitFor(() => expect(onSettled).toHaveBeenCalled())
    const sync = f.mock.calls.find(c => String(c[0]) === '/api/v1/k8s/clusters/c1/infra/sync')
    expect((sync?.[1] as RequestInit | undefined)?.method).toBe('POST')
  })

  it('keeps the commands a sync gives back (a token pasted by hand, rights refused), for the screen to show', async () => {
    let status = 'scaling'
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/workers') && !init?.method) return { ok: true, status: 200, json: async () => ({ status }) }
      return { ok: false, status: 403, json: async () => ({ labels: [], acl: { missing: ['Permissions.Modify'], commands: ['pveum acl modify /vms/105'] } }) }
    }))
    const { result } = renderHook(() => useWorkerChange('c1'))
    await waitFor(() => expect(result.current.state?.status).toBe('scaling'))
    status = 'ready'
    await result.current.reload()
    await waitFor(() => expect(result.current.csiCommands).toEqual(['pveum acl modify /vms/105']))
  })
})
