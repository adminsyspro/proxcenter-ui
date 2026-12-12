import * as http2 from 'node:http2'
import * as net from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A WebSocket stand-in: the test plays the API server's side of the port-forward.
const { FakeWs } = vi.hoisted(() => {
  const { EventEmitter: Emitter } = require('node:events') as typeof import('node:events')
  const seen: { last: Fake | null } = { last: null }
  class Fake extends Emitter {
    static readonly OPEN = 1
    static get last() { return seen.last }
    readyState = 0
    sent: Buffer[] = []
    terminated = false
    constructor(readonly url: string, readonly protocols: string[], readonly options: any) {
      super()
      seen.last = this
    }
    send(data: Buffer, cb?: (err?: Error) => void) { this.sent.push(data); cb?.() }
    terminate() { this.terminated = true }
    open() { this.readyState = 1; this.emit('open') }
  }
  return { FakeWs: Fake }
})
vi.mock('ws', () => ({ default: FakeWs }))
vi.mock('./ssrf', () => ({ buildGuardedTransport: () => ({ agent: 'guarded-agent' }) }))

import { grpcFrame, grpcServerStream, portForward, portForwardPath, readFrames, RelayError } from './hubbleRelay'

const input: any = { clusterId: 'c1', credentialVersion: 1, server: 'https://10.0.0.1:6443/prefix/', cred: { type: 'token', value: 'tok' } }

describe('port-forward over a WebSocket', () => {
  it('builds the API path of a pod port-forward', () => {
    expect(portForwardPath('/p', 'kube-system', 'relay-1', 4245)).toBe('/p/api/v1/namespaces/kube-system/pods/relay-1/portforward?ports=4245')
  })

  it('connects with the guarded agent and the credential, drops the port headers, frames writes on channel 0', async () => {
    const pending = portForward(input, 'kube-system', 'relay-1', 4245)
    const ws = FakeWs.last!
    expect(ws.url).toBe('wss://10.0.0.1:6443/prefix/api/v1/namespaces/kube-system/pods/relay-1/portforward?ports=4245')
    expect(ws.protocols).toEqual(['v4.channel.k8s.io'])
    expect(ws.options).toMatchObject({ agent: 'guarded-agent', headers: { Authorization: 'Bearer tok' }, followRedirects: false })
    ws.open()
    const stream = await pending
    const got: Buffer[] = []
    stream.on('data', (b: Buffer) => got.push(b))
    ws.emit('message', Buffer.from([0, 0x95, 0x10]))
    ws.emit('message', Buffer.from([1, 0x95, 0x10]))
    ws.emit('message', Buffer.from([0, 1, 2, 3]))
    ws.emit('message', Buffer.alloc(0))
    await new Promise(r => setImmediate(r))
    expect(Buffer.concat(got)).toEqual(Buffer.from([1, 2, 3]))
    await new Promise<void>(r => stream.write(Buffer.from([9, 9]), () => r()))
    expect(ws.sent).toEqual([Buffer.from([0, 9, 9])])
    ws.emit('close')
    stream.destroy()
    expect(ws.terminated).toBe(true)
  })

  it('reads a client certificate credential and turns an error frame into a failure', async () => {
    const pem = '-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nBB\n-----END PRIVATE KEY-----'
    const pending = portForward({ ...input, cred: { type: 'client_cert', value: pem } }, 'kube-system', 'relay-1', 4245)
    const ws = FakeWs.last!
    expect(ws.options.headers).toEqual({})
    ws.open()
    const stream = await pending
    const failed = new Promise<Error>(r => stream.on('error', r))
    ws.emit('message', Buffer.from([1, 0x95, 0x10]))
    ws.emit('message', Buffer.from([1, ...Buffer.from('connection refused')]))
    expect((await failed).message).toMatch(/connection refused/)
  })

  it('says forbidden when the API server refuses the handshake, unreachable or blocked otherwise', async () => {
    const refused = portForward(input, 'ns', 'p', 1)
    FakeWs.last!.emit('unexpected-response', {}, { statusCode: 403 })
    await expect(refused).rejects.toMatchObject({ code: 'forbidden' })
    const missing = portForward(input, 'ns', 'p', 1)
    FakeWs.last!.emit('unexpected-response', {}, { statusCode: 404 })
    await expect(missing).rejects.toMatchObject({ code: 'unreachable' })
    const blocked = portForward(input, 'ns', 'p', 1)
    FakeWs.last!.emit('error', new Error('SSRF guard: blocked address'))
    await expect(blocked).rejects.toMatchObject({ code: 'blocked' })
    const down = portForward(input, 'ns', 'p', 1)
    FakeWs.last!.emit('error', new Error('ECONNREFUSED'))
    await expect(down).rejects.toMatchObject({ code: 'unreachable' })
  })

  it('refuses a write once the socket is closed', async () => {
    const pending = portForward(input, 'ns', 'p', 1)
    const ws = FakeWs.last!
    ws.open()
    const stream = await pending
    ws.readyState = 3
    stream.on('error', () => { /* the write callback carries it */ })
    const err = await new Promise<Error | null | undefined>(r => stream.write(Buffer.from([1]), e => r(e)))
    expect(err?.message).toMatch(/closed/)
  })
})

describe('gRPC frames', () => {
  it('frames a message and reads frames back, keeping a partial one for later', () => {
    const a = grpcFrame(Uint8Array.from([1, 2, 3]))
    expect([...a]).toEqual([0, 0, 0, 0, 3, 1, 2, 3])
    const b = grpcFrame(Uint8Array.from([4]))
    const both = Buffer.concat([a, b])
    expect(readFrames(both).messages.map(m => [...m])).toEqual([[1, 2, 3], [4]])
    const cut = readFrames(both.subarray(0, 10))
    expect(cut.messages).toHaveLength(1)
    expect([...cut.rest]).toEqual([0, 0])
    expect(() => readFrames(Buffer.from([1, 0, 0, 0, 0]))).toThrow(RelayError)
  })
})

// A real HTTP/2 server on the loopback, standing in for Hubble Relay at the end of the port-forward.
let server: http2.Http2Server | null = null
afterEach(() => { server?.close(); server = null })

async function relay(handler: (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => void): Promise<() => net.Socket> {
  server = http2.createServer()
  server.on('stream', handler)
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', () => r()))
  const { port } = server.address() as net.AddressInfo
  return () => net.connect(port, '127.0.0.1')
}

const limits = { timeoutMs: 2000, maxBytes: 1 << 20, maxMessages: 100 }

describe('gRPC server stream', () => {
  it('reads every message until the relay ends with status 0', async () => {
    let seen: { path?: string; body?: Buffer; type?: string } = {}
    const connect = await relay((stream, headers) => {
      const chunks: Buffer[] = []
      stream.on('data', (c: Buffer) => chunks.push(c))
      stream.on('end', () => {
        seen = { path: headers[':path'] as string, type: headers['content-type'] as string, body: Buffer.concat(chunks) }
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true })
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }))
        stream.write(Buffer.concat([grpcFrame(Uint8Array.from([7])), grpcFrame(Uint8Array.from([8, 9])).subarray(0, 3)]))
        stream.end(grpcFrame(Uint8Array.from([8, 9])).subarray(3))
      })
    })
    const out = await grpcServerStream(connect(), '/observer.Observer/GetFlows', Uint8Array.from([0x08, 0x05]), limits)
    expect(out.map(m => [...m])).toEqual([[7], [8, 9]])
    expect(seen).toEqual({ path: '/observer.Observer/GetFlows', type: 'application/grpc', body: Buffer.from([0, 0, 0, 0, 2, 0x08, 0x05]) })
  })

  it('stops at the message limit', async () => {
    const connect = await relay((stream) => {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' })
      stream.write(Buffer.concat([1, 2, 3].map(n => grpcFrame(Uint8Array.from([n])))))
    })
    const out = await grpcServerStream(connect(), '/x', new Uint8Array(), { ...limits, maxMessages: 2 })
    expect(out).toHaveLength(2)
  })

  it('fails on a gRPC error status, an HTTP error, too large an answer, or no answer', async () => {
    let mode = 'status'
    const connect = await relay((stream) => {
      if (mode === 'status') stream.respond({ ':status': 200, 'grpc-status': '14', 'grpc-message': 'unavailable' }, { endStream: true })
      else if (mode === 'http') stream.respond({ ':status': 404 }, { endStream: true })
      else if (mode === 'big') { stream.respond({ ':status': 200 }); stream.write(Buffer.alloc(64)) }
      // 'silent': never answers
    })
    await expect(grpcServerStream(connect(), '/x', new Uint8Array(), limits)).rejects.toMatchObject({ code: 'relay', message: 'Hubble Relay: unavailable' })
    mode = 'http'
    await expect(grpcServerStream(connect(), '/x', new Uint8Array(), limits)).rejects.toMatchObject({ code: 'relay', message: 'Hubble Relay answered HTTP 404' })
    mode = 'big'
    await expect(grpcServerStream(connect(), '/x', new Uint8Array(), { ...limits, maxBytes: 16 })).rejects.toMatchObject({ code: 'too_large' })
    mode = 'silent'
    await expect(grpcServerStream(connect(), '/x', new Uint8Array(), { ...limits, timeoutMs: 200 })).rejects.toMatchObject({ code: 'timeout' })
  })

  it('keeps what came before a timeout', async () => {
    const connect = await relay((stream) => {
      stream.respond({ ':status': 200 })
      stream.write(grpcFrame(Uint8Array.from([5])))
    })
    const out = await grpcServerStream(connect(), '/x', new Uint8Array(), { ...limits, timeoutMs: 300 })
    expect(out.map(m => [...m])).toEqual([[5]])
  })
})
