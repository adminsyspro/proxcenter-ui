import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor, cleanup } from '@testing-library/react'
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

  it('once the added workers have joined, syncs the driver again and reads the run again', async () => {
    let status = 'scaling'
    let joined = false
    const layout = { controlPlane: [{ name: 'dev-cp-1', ip: '', vmid: 1 }], workers: [{ name: 'dev-worker-1', ip: '', vmid: 2 }] }
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/workers') && !init?.method) return { ok: true, status: 200, json: async () => ({ status, layout }) }
      if (url.includes('kind=node')) {
        const items = [{ name: 'dev-cp-1', summary: { ready: 'True' } }, ...(joined ? [{ name: 'dev-worker-1', summary: { ready: 'True' } }] : [])]
        return { ok: true, status: 200, json: async () => ({ items }) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    })
    vi.stubGlobal('fetch', f)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { result } = renderHook(() => useWorkerChange('c1'), { reactStrictMode: true })
      await waitFor(() => expect(result.current.state?.status).toBe('scaling'))
      status = 'completed'
      await result.current.reload()
      const syncs = () => f.mock.calls.filter(c => String(c[0]).endsWith('/infra/sync')).length
      await waitFor(() => expect(syncs()).toBe(1))
      const reads = f.mock.calls.filter(c => String(c[0]).endsWith('/workers')).length
      joined = true
      await vi.advanceTimersByTimeAsync(10_000)
      await waitFor(() => expect(syncs()).toBe(2))
      await waitFor(() => expect(f.mock.calls.filter(c => String(c[0]).endsWith('/workers')).length).toBe(reads + 1))
    } finally {
      vi.useRealTimers()
    }
  })

  // The Nodes table shows the workers being added at once, waiting, until
  // Kubernetes lists them ready.
  it('keeps the workers being added as pending until they have joined', async () => {
    let status = 'scaling'
    let joined = false
    const layout = { controlPlane: [{ name: 'dev-cp-1', ip: '10.0.0.2', vmid: 1 }], workers: [{ name: 'dev-worker-1', ip: '10.0.0.5', vmid: 2 }] }
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/workers') && !init?.method) return { ok: true, status: 200, json: async () => ({ status, layout }) }
      if (url.includes('kind=node')) {
        const items = [{ name: 'dev-cp-1', summary: { ready: 'True' } }, ...(joined ? [{ name: 'dev-worker-1', summary: { ready: 'True' } }] : [])]
        return { ok: true, status: 200, json: async () => ({ items }) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }))
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { result } = renderHook(() => useWorkerChange('c1'), { reactStrictMode: true })
      await waitFor(() => expect(result.current.state?.status).toBe('scaling'))
      act(() => result.current.expectNodes([{ name: 'dev-worker-1', ip: '10.0.0.5' }]))
      expect(result.current.pending).toEqual([{ name: 'dev-worker-1', ip: '10.0.0.5' }])
      status = 'completed'
      await result.current.reload()
      await waitFor(() => expect(result.current.pending).toEqual([{ name: 'dev-worker-1', ip: '10.0.0.5' }]))
      joined = true
      await vi.advanceTimersByTimeAsync(10_000)
      await waitFor(() => expect(result.current.pending).toEqual([]))
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the pending workers when the change fails', async () => {
    let body: Record<string, unknown> = { status: 'scaling' }
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => (url.endsWith('/workers') && !init?.method
      ? { ok: true, status: 200, json: async () => body }
      : { ok: true, status: 200, json: async () => ({}) })))
    const { result } = renderHook(() => useWorkerChange('c1'))
    await waitFor(() => expect(result.current.state?.status).toBe('scaling'))
    act(() => result.current.expectNodes([{ name: 'dev-worker-1', ip: '10.0.0.5' }]))
    body = { status: 'completed', error: 'worker change failed: tofu apply: exit status 1', layout: { controlPlane: [], workers: [] } }
    await result.current.reload()
    await waitFor(() => expect(result.current.pending).toEqual([]))
  })

  // The run lists a new worker only once its VM exists: a page reloaded
  // during the change keeps the waiting row from the tab's storage.
  it('keeps the pending workers across a reload of the page', async () => {
    sessionStorage.clear()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => (url.endsWith('/workers') && !init?.method
      ? { ok: true, status: 200, json: async () => ({ status: 'scaling' }) }
      : { ok: true, status: 200, json: async () => ({}) })))
    const first = renderHook(() => useWorkerChange('c1'))
    await waitFor(() => expect(first.result.current.state?.status).toBe('scaling'))
    act(() => first.result.current.expectNodes([{ name: 'dev-worker-1', ip: '10.0.0.5' }]))
    first.unmount()
    const again = renderHook(() => useWorkerChange('c1'))
    expect(again.result.current.pending).toEqual([{ name: 'dev-worker-1', ip: '10.0.0.5' }])
    expect(renderHook(() => useWorkerChange('other')).result.current.pending).toEqual([])
  })

  it('drops pending workers kept from before when the change failed meanwhile', async () => {
    sessionStorage.clear()
    sessionStorage.setItem('pxc-k8s-pending-workers:c1', JSON.stringify([{ name: 'dev-worker-1', ip: '10.0.0.5' }]))
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: 'completed', error: 'tofu apply: exit status 1', layout: { controlPlane: [], workers: [] } }) })))
    const { result } = renderHook(() => useWorkerChange('c1'))
    await waitFor(() => expect(result.current.pending).toEqual([]))
    expect(sessionStorage.getItem('pxc-k8s-pending-workers:c1')).toBeNull()
  })

  it('reads nothing for a caller without a right on the whole cluster', async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: 'scaling' }) }))
    vi.stubGlobal('fetch', f)
    const { result } = renderHook(() => useWorkerChange('c1', undefined, false))
    await new Promise(r => setTimeout(r, 20))
    expect(f).not.toHaveBeenCalled()
    expect(result.current.state).toBeNull()
  })
})
