/**
 * roadmap#285: ws-proxy reports the end of a VDI stream. SPICE opens one
 * socket per channel, so the end is sent once, when the last socket of the
 * session closes; open sessions are reported alive on a heartbeat.
 */
import { createRequire } from 'node:module'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const WS_PROXY = path.join(path.resolve(__dirname, '..', '..', '..'), 'ws-proxy.js')
const ENV_BEFORE = { ...process.env }
let proxy: any

beforeAll(() => { proxy = nodeRequire(WS_PROXY) })
afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in ENV_BEFORE)) delete process.env[key]
  Object.assign(process.env, ENV_BEFORE)
})

describe('VDI session tracker', () => {
  it('sends one end, when the last of three SPICE channels closes', () => {
    const post = vi.fn(async () => {})
    const t = proxy.createVdiTracker({ post, heartbeatMs: 0 })
    const closes = [t.open('vs-1'), t.open('vs-1'), t.open('vs-1')]
    closes[0](); closes[1]()
    expect(post).not.toHaveBeenCalled()
    closes[2]()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith({ action: 'end', vdiSessionId: 'vs-1', reason: 'closed' })
  })

  it('ignores a socket closed twice', () => {
    const post = vi.fn(async () => {})
    const t = proxy.createVdiTracker({ post, heartbeatMs: 0 })
    const a = t.open('vs-2'); const b = t.open('vs-2')
    a(); a()
    expect(post).not.toHaveBeenCalled()
    b()
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('reports the open sessions alive on each heartbeat, none once they ended', () => {
    vi.useFakeTimers()
    const post = vi.fn(async () => {})
    const t = proxy.createVdiTracker({ post, heartbeatMs: 60_000 })
    const close = t.open('vs-3'); t.open('vs-4')
    vi.advanceTimersByTime(60_000)
    expect(post).toHaveBeenCalledWith({ action: 'heartbeat', vdiSessionIds: ['vs-3', 'vs-4'] })
    close()
    post.mockClear()
    vi.advanceTimersByTime(60_000)
    expect(post).toHaveBeenCalledWith({ action: 'heartbeat', vdiSessionIds: ['vs-4'] })
    t.stop()
    vi.useRealTimers()
  })

  it('stays quiet without a VDI session', () => {
    vi.useFakeTimers()
    const post = vi.fn(async () => {})
    const t = proxy.createVdiTracker({ post, heartbeatMs: 1000 })
    vi.advanceTimersByTime(5000)
    expect(post).not.toHaveBeenCalled()
    t.stop()
    vi.useRealTimers()
  })
})

/** A socket of a stream as the tracker sees it: what closing it did. */
function fakeSocket() {
  return { closed: null as null | { code: number; reason: string }, close(code: number, reason: string) { this.closed = { code, reason } } }
}

describe('closing the streams of a VDI session (one console per desktop)', () => {
  it('closes in 4409 every socket of the session, SPICE channels included, and none of another session', () => {
    const post = vi.fn(async () => ({}))
    const t = proxy.createVdiTracker({ post, heartbeatMs: 0 })
    const [a, b, c] = [fakeSocket(), fakeSocket(), fakeSocket()]
    t.open('vs-1', (code: number, reason: string) => a.close(code, reason))
    t.open('vs-1', (code: number, reason: string) => b.close(code, reason))
    t.open('vs-2', (code: number, reason: string) => c.close(code, reason))
    expect(t.closeVdiStreams('vs-1', 'replaced')).toBe(2)
    expect(a.closed).toEqual({ code: 4409, reason: 'replaced' })
    expect(b.closed).toEqual({ code: 4409, reason: 'replaced' })
    expect(c.closed).toBeNull()
    expect(t.closeVdiStreams('unknown', 'disconnected')).toBe(0)
  })

  it('closes in 4410 with reason logged_off every socket of a session ended by a Windows sign-out', () => {
    const post = vi.fn(async () => ({}))
    const t = proxy.createVdiTracker({ post, heartbeatMs: 0 })
    const [a, b, c] = [fakeSocket(), fakeSocket(), fakeSocket()]
    t.open('vs-1', (code: number, reason: string) => a.close(code, reason))
    t.open('vs-1', (code: number, reason: string) => b.close(code, reason))
    t.open('vs-2', (code: number, reason: string) => c.close(code, reason))
    expect(t.closeVdiStreams('vs-1', 'logged_off')).toBe(2)
    expect(a.closed).toEqual({ code: 4410, reason: 'logged_off' })
    expect(b.closed).toEqual({ code: 4410, reason: 'logged_off' })
    expect(c.closed).toBeNull()
  })

  it('closes in 1012 a session ended for any other reason, like the heartbeat does', () => {
    const post = vi.fn(async () => ({}))
    const t = proxy.createVdiTracker({ post, heartbeatMs: 0 })
    const a = fakeSocket()
    t.open('vs-x', (code: number, reason: string) => a.close(code, reason))
    expect(t.closeVdiStreams('vs-x', 'lost')).toBe(1)
    expect(a.closed).toEqual({ code: 1012, reason: 'lost' })
  })

  it('still counts a closed socket once: its release ends the session once', () => {
    const post = vi.fn(async () => ({}))
    const t = proxy.createVdiTracker({ post, heartbeatMs: 0 })
    let release = () => {}
    release = t.open('vs-1', () => release())
    expect(t.closeVdiStreams('vs-1', 'replaced')).toBe(1)
    release()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith({ action: 'end', vdiSessionId: 'vs-1', reason: 'closed' })
    expect(t.closeVdiStreams('vs-1', 'replaced')).toBe(0)
  })

  it('closes in 4409 the sockets of the sessions the heartbeat answer says were replaced or disconnected (stream held by this replica)', async () => {
    vi.useFakeTimers()
    const post = vi.fn(async (body: any) => (body.action === 'heartbeat' ? { alive: 1, ended: [{ id: 'vs-1', reason: 'replaced' }] } : {}))
    const t = proxy.createVdiTracker({ post, heartbeatMs: 60_000 })
    const [a, b, c] = [fakeSocket(), fakeSocket(), fakeSocket()]
    t.open('vs-1', (code: number, reason: string) => a.close(code, reason))
    t.open('vs-1', (code: number, reason: string) => b.close(code, reason))
    t.open('vs-2', (code: number, reason: string) => c.close(code, reason))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(post).toHaveBeenCalledWith({ action: 'heartbeat', vdiSessionIds: ['vs-1', 'vs-2'] })
    expect(a.closed).toEqual({ code: 4409, reason: 'replaced' })
    expect(b.closed).toEqual({ code: 4409, reason: 'replaced' })
    expect(c.closed).toBeNull()
    t.stop()
    vi.useRealTimers()
  })

  it('closes in 4409 with reason disconnected, in 4410 with reason logged_off, and in 1012 every other end (lost, closed, upstream_error), so the portal reconnects', async () => {
    vi.useFakeTimers()
    const ended = [
      { id: 'vs-disc', reason: 'disconnected' },
      { id: 'vs-out', reason: 'logged_off' },
      { id: 'vs-lost', reason: 'lost' },
      { id: 'vs-closed', reason: 'closed' },
      { id: 'vs-up', reason: 'upstream_error' },
    ]
    const post = vi.fn(async (body: any) => (body.action === 'heartbeat' ? { alive: 1, ended } : {}))
    const t = proxy.createVdiTracker({ post, heartbeatMs: 60_000 })
    const socks: Record<string, ReturnType<typeof fakeSocket>> = {}
    for (const { id } of [...ended, { id: 'vs-alive' }]) {
      const s = fakeSocket()
      socks[id] = s
      t.open(id, (code: number, reason: string) => s.close(code, reason))
    }
    await vi.advanceTimersByTimeAsync(60_000)
    expect(socks['vs-disc'].closed).toEqual({ code: 4409, reason: 'disconnected' })
    expect(socks['vs-out'].closed).toEqual({ code: 4410, reason: 'logged_off' })
    expect(socks['vs-lost'].closed).toEqual({ code: 1012, reason: 'lost' })
    expect(socks['vs-closed'].closed).toEqual({ code: 1012, reason: 'closed' })
    expect(socks['vs-up'].closed).toEqual({ code: 1012, reason: 'upstream_error' })
    expect(socks['vs-alive'].closed).toBeNull()
    t.stop()
    vi.useRealTimers()
  })

  it('ignores malformed entries of the heartbeat answer', async () => {
    vi.useFakeTimers()
    const post = vi.fn(async () => ({ alive: 1, ended: ['vs-1', { id: 7 }, null, { reason: 'replaced' }] }))
    const t = proxy.createVdiTracker({ post, heartbeatMs: 1000 })
    const a = fakeSocket()
    t.open('vs-1', (code: number, reason: string) => a.close(code, reason))
    await vi.advanceTimersByTimeAsync(1000)
    expect(a.closed).toBeNull()
    t.stop()
    vi.useRealTimers()
  })

  it('ignores a heartbeat answer without ended, or a failed one', async () => {
    vi.useFakeTimers()
    const post = vi.fn(async () => null)
    const t = proxy.createVdiTracker({ post, heartbeatMs: 1000 })
    const a = fakeSocket()
    t.open('vs-1', (code: number, reason: string) => a.close(code, reason))
    await vi.advanceTimersByTimeAsync(1000)
    post.mockRejectedValue(new Error('down'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(a.closed).toBeNull()
    t.stop()
    vi.useRealTimers()
  })

  it('exposes closeVdiStreams to the Next routes of the same process through a global registry', () => {
    const registry = (globalThis as any)[Symbol.for('proxcenter.vdi.streams')]
    expect(typeof registry?.closeVdiStreams).toBe('function')
    expect(registry.closeVdiStreams('nothing-open', 'replaced')).toBe(0)
  })
})

describe('a SPICE channel of a VDI session, closed on demand', () => {
  it('closes the browser socket in 4409 and drops the upstream link', async () => {
    const net = nodeRequire('node:net')
    const { EventEmitter } = nodeRequire('node:events')
    let upstreamClosed!: Promise<void>
    // The fake spiceproxy reads (and ignores) the CONNECT, so that it sees the end.
    const server = net.createServer((sock: any) => { sock.resume(); upstreamClosed = new Promise<void>(r => sock.on('close', () => r())) })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const port = server.address().port
    const realFetch = globalThis.fetch
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ proxyticket: 't', proxyHost: '127.0.0.1', proxyPort: port, tlsPort: 61000, vdiSessionId: 'vs-spice' }), { status: 200 }))
    globalThis.fetch = fetchMock as any
    try {
      const ws: any = new EventEmitter()
      ws.readyState = 1
      ws.send = vi.fn()
      ws.close = vi.fn((code: number, reason: string) => { ws.readyState = 3; ws.closedWith = { code, reason }; ws.emit('close') })
      await proxy.handleWsConnection(ws, { url: '/ws/spice/sp-1', headers: {} })
      await vi.waitFor(() => expect(upstreamClosed).toBeDefined())
      const registry = (globalThis as any)[Symbol.for('proxcenter.vdi.streams')]
      expect(registry.closeVdiStreams('vs-spice', 'replaced')).toBe(1)
      expect(ws.closedWith).toEqual({ code: 4409, reason: 'replaced' })
      await upstreamClosed
      // The release of the closed socket reports the end once.
      expect(fetchMock.mock.calls.filter((c: any[]) => String(c[0]).endsWith('/api/internal/vdi/session'))).toHaveLength(1)
      expect(registry.closeVdiStreams('vs-spice', 'replaced')).toBe(0)
    } finally {
      globalThis.fetch = realFetch
      server.close()
    }
  })
})

describe('a noVNC console of a VDI session, closed on demand', () => {
  it('closes the browser socket in 4409 and the PVE socket', async () => {
    const { WebSocketServer } = nodeRequire('ws')
    const { EventEmitter } = nodeRequire('node:events')
    const pve = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>(r => pve.on('listening', () => r()))
    let pveClosed!: Promise<void>
    pve.on('connection', (sock: any) => { pveClosed = new Promise<void>(r => sock.on('close', () => r())) })
    const realFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      baseUrl: `http://127.0.0.1:${pve.address().port}`, port: 5900, ticket: 't', node: 'pve1', type: 'qemu', vmid: '100', vdiSessionId: 'vs-vnc',
    }), { status: 200 })) as any
    try {
      const ws: any = new EventEmitter()
      ws.readyState = 1
      ws.send = vi.fn()
      ws.close = vi.fn((code: number, reason: string) => { ws.readyState = 3; ws.closedWith = { code, reason }; ws.emit('close') })
      await proxy.handleWsConnection(ws, { url: '/ws/console/cs-1', headers: {} })
      await vi.waitFor(() => expect(pveClosed).toBeDefined())
      const registry = (globalThis as any)[Symbol.for('proxcenter.vdi.streams')]
      expect(registry.closeVdiStreams('vs-vnc', 'disconnected')).toBe(1)
      expect(ws.closedWith).toEqual({ code: 4409, reason: 'disconnected' })
      await pveClosed
    } finally {
      globalThis.fetch = realFetch
      pve.close()
    }
  })
})
