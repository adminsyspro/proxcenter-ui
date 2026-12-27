import { afterEach, describe, expect, it, vi } from 'vitest'

import { cloneGuest } from './cloneGuestClient'

const UPID = 'UPID:pve1:0001:0002:0003:qmclone:9940:root@pam:'
const source = { connId: 'c 1', node: 'pve1', type: 'qemu', vmid: '9940' }
const params = { targetNode: 'pve2', newVmid: 150, name: '', full: false }
const t = ((key: string) => key) as Parameters<typeof cloneGuest>[2]

function answer(body: string, status = 200) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body, { status }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => vi.unstubAllGlobals())

describe('cloneGuest', () => {
  it('posts the clone to the source guest and returns its task', async () => {
    const fetchMock = answer(JSON.stringify({ data: UPID }))

    await expect(cloneGuest(source, { ...params, ha: true }, t)).resolves.toBe(UPID)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/v1/connections/c%201/guests/qemu/pve1/9940/clone')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ newid: 150, target: 'pve2', full: 0, ha: true })
  })

  it('returns null when the server gives no task', async () => {
    answer(JSON.stringify({ data: null }))
    await expect(cloneGuest(source, params, t)).resolves.toBeNull()
  })

  it('throws the reason of a refusal', async () => {
    answer(JSON.stringify({ error: 'Forbidden' }), 403)
    await expect(cloneGuest(source, params, t)).rejects.toThrow('Forbidden')
  })

  it('names the quota that was reached', async () => {
    answer(JSON.stringify({ error: 'Quota exceeded', violations: ['VMs: 6/6 used', 'RAM: 8/8 GB used'] }), 409)
    await expect(cloneGuest(source, params, t)).rejects.toThrow('Quota exceeded (VMs: 6/6 used; RAM: 8/8 GB used)')
  })

  it('throws the status when a proxy answers in HTML', async () => {
    answer('<html><head></head></html>', 504)
    await expect(cloneGuest(source, params, t)).rejects.toThrow('HTTP 504')
  })
})
