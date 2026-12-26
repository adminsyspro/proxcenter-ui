/**
 * ws-proxy (frontend/ws-proxy.mts, roadmap#298): a browser that leaves while
 * its console session is fetched gets no upstream and no watched console; one
 * that stays gets its upstream as before. The upstream is a local server that
 * only counts the connections it receives (the shell dials wss://, so its TLS
 * handshake fails there: the connection is what counts).
 */
import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:http'
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net'
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const proxy = nodeRequire(path.resolve(__dirname, '../../../ws-proxy.mts'))

class FakeClient extends EventEmitter {
  readyState = 1
  closed: { code?: number; reason?: string } | null = null
  close(code?: number, reason?: string) {
    this.closed = { code, reason }
    this.readyState = 3
    this.emit('close', code, reason)
  }
  send() {}
}

let upstream: Server
let upgrades = 0 // upstream connections
let port = 0

beforeAll(async () => {
  upstream = createServer()
  upstream.on('connection', (socket) => {
    upgrades++
    socket.destroy()
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  port = (upstream.address() as AddressInfo).port
})
afterAll(() => new Promise<void>(resolve => upstream.close(() => resolve())))
afterEach(() => {
  vi.unstubAllGlobals()
  upgrades = 0
})

const grant = { id: 'g1', userId: 'u1', sid: 's1', tenantId: 'default', target: { kind: 'guest' }, openedAt: 0 }
const sessions: Record<string, () => Record<string, unknown>> = {
  console: () => ({ baseUrl: `http://127.0.0.1:${port}`, port: 5900, ticket: 't', node: 'pve1', type: 'qemu', vmid: '100', insecure: true, grant }),
  shell: () => ({ host: '127.0.0.1', pvePort: port, port: 5900, ticket: 't', node: 'pve1', user: 'root@pam', insecure: true, grant }),
  spice: () => ({ proxyticket: 'p', proxyHost: '127.0.0.1', proxyPort: port, tlsPort: 61000, insecure: true, grant }),
}

/** Opens /ws/<route>/s1; `leave` closes the browser socket while the session is fetched. */
async function open(route: 'console' | 'shell' | 'spice', leave: boolean) {
  const client = new FakeClient()
  vi.stubGlobal('fetch', vi.fn(async () => {
    if (leave) client.close(1001, 'gone')
    return { ok: true, json: async () => sessions[route]() }
  }))
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  await proxy.handleWsConnection(client, { url: `/api/internal/ws/${route}/s1`, headers: { host: 'localhost' } })
  await new Promise(r => setTimeout(r, 300))
  const said = log.mock.calls.map(c => String(c[0]))
  log.mockRestore()
  error.mockRestore()
  return { client, said }
}

describe('ws-proxy and a browser that leaves early', () => {
  it.each(['console', 'shell', 'spice'] as const)('opens no upstream for a %s whose browser left during the fetch', async (route) => {
    const { said } = await open(route, true)
    expect(upgrades).toBe(0)
    expect(said.some(l => l.includes('left before its session resolved'))).toBe(true)
  })

  it.each(['console', 'shell'] as const)('gives up the upstream of a %s still being opened when the browser leaves', async (route) => {
    const held: Socket[] = []
    const waiting = createNetServer(s => { held.push(s); s.on('error', () => {}) })
    await new Promise<void>(resolve => waiting.listen(0, '127.0.0.1', resolve))
    const answering = port
    port = (waiting.address() as AddressInfo).port
    try {
      const { client } = await open(route, false)
      expect(held).toHaveLength(1)
      const closed = new Promise<void>(resolve => held[0].on('close', () => resolve()))
      held[0].resume()
      client.close(1001, 'gone')
      await closed
    } finally {
      port = answering
      for (const s of held) s.destroy()
      await new Promise(resolve => waiting.close(resolve))
    }
  })

  it.each(['console', 'shell', 'spice'] as const)('still opens the upstream of a %s whose browser stays', async (route) => {
    const { client } = await open(route, false)
    expect(upgrades).toBe(1)
    client.close(1000, '')
  })
})
