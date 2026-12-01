import { afterEach, describe, expect, it, vi } from 'vitest'

import { fetchJson } from './fetchJson'

afterEach(() => { vi.unstubAllGlobals() })

describe('fetchJson', () => {
  it('resolves to the JSON body of a 2xx answer', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ keys: [1] }) }))

    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchJson<{ keys: number[] }>('/api/v1/ssh/host-keys')).resolves.toEqual({ keys: [1] })
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/ssh/host-keys')
  })

  it('rejects with the HTTP status of a non-2xx answer, without reading the body', async () => {
    const json = vi.fn()

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json })))

    await expect(fetchJson('/api/v1/ssh/allowlist')).rejects.toThrow('HTTP 503')
    expect(json).not.toHaveBeenCalled()
  })

  it('passes a network failure through', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))

    await expect(fetchJson('/api/v1/connections')).rejects.toThrow('Failed to fetch')
  })
})
