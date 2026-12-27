/**
 * ws-proxy (frontend/ws-proxy.mts): the handshake is accepted before the
 * session is read, so whatever the request carries, a socket that gets no
 * session is closed.
 */
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const proxy = nodeRequire(path.resolve(__dirname, '../../../ws-proxy.mts'))

class FakeClient extends EventEmitter {
  readyState = 1
  code: number | undefined
  close(code?: number) {
    this.code = code
    this.readyState = 3
    this.emit('close', code)
  }
  send() {}
}

async function open(url: string, host: string | undefined) {
  const client = new FakeClient()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, text: async () => 'not found' })))
  await proxy.handleWsConnection(client, { url, headers: { host } })
  return client
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a WebSocket request that names no session', () => {
  it.each(['localhost', '[', 'a b', '', 'h:99999', undefined])('is closed as an unknown session whatever its Host: %j', async (host) => {
    expect((await open('/ws/shell/s1', host)).code).toBe(4001)
  })

  it.each(['//', 'http://[/ws/shell/s1', '/ws/shell/%', '/ws/'])('is closed whatever its URL: %j', async (url) => {
    expect((await open(url, 'localhost')).code).toBeGreaterThanOrEqual(1000)
  })

  it('is closed when its handling fails', async () => {
    const client = new FakeClient()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await proxy.handleWsConnection(client, { get url() { throw new Error('boom') }, headers: {} })
    expect(client.code).toBe(1011)
  })
})
