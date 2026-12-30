/**
 * The loopback listeners HAProxy hands the published ports of an HA node to
 * (frontend/proxy-relay.mts), over real sockets. Loaded by Node
 * itself, as start.mts does.
 */
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { generateSelfSigned } from '@/lib/tls/selfSigned'

const nodeRequire = createRequire(import.meta.url)
const ROOT = path.resolve(__dirname, '../../..')
const relay = nodeRequire(path.join(ROOT, 'proxy-relay.mts'))

type Relay = { port: number; close(): Promise<void> }

const SIGNATURE = Buffer.from('0d0a0d0a000d0a515549540a', 'hex')
const quiet = { error: vi.fn() }
const closers: (() => unknown)[] = []

function header(command: number, family: number, body: Buffer) {
  const fixed = Buffer.alloc(4)
  fixed[0] = 0x20 | command
  fixed[1] = family
  fixed.writeUInt16BE(body.length, 2)
  return Buffer.concat([SIGNATURE, fixed, body])
}
const v4 = (addr: string, tlv = Buffer.alloc(0)) => header(1, 0x11, Buffer.concat([Buffer.from(addr.split('.').map(Number)), Buffer.from([10, 0, 0, 1, 0x30, 0x39, 0, 80]), tlv]))
const v6 = (hex: string) => header(1, 0x21, Buffer.concat([Buffer.from(hex, 'hex'), Buffer.alloc(16), Buffer.from([0x30, 0x39, 0, 80])]))

const listen = (s: net.Server) => new Promise<number>(resolve => s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)))

const onRequest = (req: http.IncomingMessage, res: http.ServerResponse) => {
  relay.stampForwardedFor(req)
  let size = 0
  req.on('data', d => { size += d.length })
  req.on('end', () => res.end(JSON.stringify({ xff: req.headers['x-forwarded-for'] ?? null, size })))
}

async function open(server: net.Server): Promise<Relay> {
  await listen(server)
  const r = await relay.openRelay(0, () => server, quiet)
  closers.push(() => { (server as http.Server).closeAllConnections?.(); server.close(); void r.close() })
  return r
}

/** Writes the chunks one after the other, resolves with everything read once the peer closes. */
function raw(port: number, chunks: (Buffer | string)[], gapMs = 0) {
  return new Promise<string>((resolve, reject) => {
    let out = ''
    const s = net.connect(port, '127.0.0.1', async () => {
      for (const c of chunks) {
        s.write(c)
        if (gapMs) await new Promise(r => setTimeout(r, gapMs))
      }
    })
    s.on('data', d => { out += d })
    s.on('error', e => ((e as NodeJS.ErrnoException).code === 'ECONNRESET' ? resolve(out) : reject(e)))
    s.on('close', () => resolve(out))
  })
}
const get = (headers = '') => `GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${headers}\r\n`
const xffOf = (answer: string) => JSON.parse(answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1)).xff

let cert: { certPem: string; keyPem: string }
beforeAll(async () => { cert = await generateSelfSigned({ commonName: 'node', sanNames: ['node'] }) })
afterEach(() => { for (const c of closers.splice(0)) c(); quiet.error.mockClear() })

describe('proxy-relay.mts over HTTP', () => {
  it('gives the server the address HAProxy announced, IPv4, IPv6 and IPv4 on a dual-stack bind', async () => {
    const { port } = await open(http.createServer(onRequest))
    expect(xffOf(await raw(port, [v4('192.0.2.7'), get()]))).toBe('192.0.2.7')
    expect(xffOf(await raw(port, [v6('20010db8000000000000000000000042'), get()]))).toBe('2001:db8::42')
    expect(xffOf(await raw(port, [v6('00000000000000000000ffffc0000207'), get()]))).toBe('192.0.2.7')
  })

  it('appends it after what the client wrote, so one trusted proxy reads the announced address', async () => {
    const { port } = await open(http.createServer(onRequest))
    expect(xffOf(await raw(port, [v4('192.0.2.7'), get('X-Forwarded-For: 6.6.6.6\r\n')]))).toBe('6.6.6.6, 192.0.2.7')
  })

  it('leaves the header of a reverse proxy on the node alone', async () => {
    const { port } = await open(http.createServer(onRequest))
    expect(xffOf(await raw(port, [v4('127.0.0.1'), get('X-Forwarded-For: 198.51.100.4\r\n')]))).toBe('198.51.100.4')
  })

  it('reads a header cut anywhere, or sent with the request, TLVs skipped', async () => {
    const { port } = await open(http.createServer(onRequest))
    const whole = Buffer.concat([v4('192.0.2.7', Buffer.from([4, 0, 2, 1, 2])), Buffer.from(get())])
    expect(xffOf(await raw(port, [whole]))).toBe('192.0.2.7')
    expect(xffOf(await raw(port, [whole.subarray(0, 5), whole.subarray(5, 20), whole.subarray(20, 40), whole.subarray(40)], 15))).toBe('192.0.2.7')
  })

  it('closes a connection without a valid header, nothing reaching the server', async () => {
    const seen = vi.fn()
    const server = http.createServer(onRequest)
    server.on('connection', seen)
    const { port } = await open(server)
    const badVersion = v4('192.0.2.7'); badVersion[12] = 0x11
    const badCommand = v4('192.0.2.7'); badCommand[12] = 0x22
    const tooLong = v4('192.0.2.7'); tooLong.writeUInt16BE(4096, 14)
    const truncated = header(1, 0x11, Buffer.from([1, 2, 3, 4]))
    const unixSocket = header(1, 0x31, Buffer.alloc(216))
    for (const bad of [Buffer.from(get()), Buffer.from('PROXY TCP4 1.2.3.4 1.2.3.4 1 2\r\n'), badVersion, badCommand, tooLong, truncated, unixSocket]) {
      expect(await raw(port, [bad, get()])).toBe('')
    }
    expect(seen).not.toHaveBeenCalled()
  })

  it("answers HAProxy's health check while the server listens, and closes it otherwise", async () => {
    const server = http.createServer(onRequest)
    const { port } = await open(server)
    const check = header(0, 0, Buffer.alloc(0))
    expect(await raw(port, [check])).toBe(relay.CHECK_ANSWER)
    await new Promise(r => server.close(r))
    expect(await raw(port, [check])).toBe('')
  })

  it('hands an upgrade over with the address', async () => {
    const server = http.createServer(onRequest)
    server.on('upgrade', (req, socket) => {
      relay.stampForwardedFor(req)
      socket.end(`HTTP/1.1 101 Switching Protocols\r\n\r\n{"xff":"${req.headers['x-forwarded-for']}"}`)
    })
    const { port } = await open(server)
    expect(xffOf(await raw(port, [v4('192.0.2.7'), 'GET /ws/shell HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n']))).toBe('192.0.2.7')
  })

  it('waits for the connections it accepted before close() resolves', async () => {
    let finish = () => {}
    const server = http.createServer((_req, res) => { finish = () => res.end('{"xff":"late"}') })
    const r = await open(server)
    const answer = raw(r.port, [v4('192.0.2.7'), get()])
    await vi.waitFor(() => expect(finish.toString()).toContain('late'))
    let closed = false
    const closing = r.close().then(() => { closed = true })
    await new Promise(res => setTimeout(res, 50))
    expect(closed).toBe(false)
    finish()
    expect(xffOf(await answer)).toBe('late')
    await closing
  })

  it('reports a port already taken without throwing', async () => {
    const { port } = await open(http.createServer(onRequest))
    expect(await relay.openRelay(port, () => null, quiet)).toBeNull()
    expect(quiet.error).toHaveBeenCalledWith(expect.stringContaining(`127.0.0.1:${port}`))
  })
})

describe('proxy-relay.mts over HTTPS', () => {
  it('finds the address under the TLS connection, with a large body in both segments', async () => {
    const { port } = await open(https.createServer({ cert: cert.certPem, key: cert.keyPem }, onRequest))
    const one = (addr: string) => new Promise<{ xff: string; size: number }>((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write(v4(addr))
        const req = http.request({
          method: 'POST',
          headers: { 'X-Forwarded-For': '6.6.6.6' },
          createConnection: () => tls.connect({ socket: s, ca: cert.certPem, servername: 'node' }),
        }, res => {
          let b = ''
          res.on('data', d => { b += d })
          res.on('end', () => { s.destroy(); resolve(JSON.parse(b)) })
        })
        req.on('error', reject)
        req.end(Buffer.alloc(1_000_000, 1))
      })
      s.on('error', reject)
    })
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => one(`192.0.2.${i + 1}`)))
    answers.forEach((a, i) => expect(a).toEqual({ xff: `6.6.6.6, 192.0.2.${i + 1}`, size: 1_000_000 }))
  })
})

describe('requests that did not come through the relay', () => {
  it('are left as they are', () => {
    const req = { headers: { 'x-forwarded-for': '6.6.6.6' }, socket: { remoteAddress: '10.0.0.5' } }
    relay.stampForwardedFor(req)
    expect(req.headers['x-forwarded-for']).toBe('6.6.6.6')
    expect(relay.relayPeer(req.socket)).toBeNull()
    expect(relay.relayPeer(undefined)).toBeNull()
  })
})

describe('packaging', () => {
  it('every file the server loads is copied into the image and the packages', () => {
    const wanted = new Set(['start.js'])
    for (const f of wanted) {
      for (const m of readFileSync(path.join(ROOT, f), 'utf8').matchAll(/(?:from |import\()'\.\/([^']+)'/g)) wanted.add(m[1])
    }
    expect([...wanted].sort()).toEqual(['broker-listener.mts', 'broker-verify.mts', 'k8s-relay.mts', 'proxy-relay.mts', 'start.js', 'start.mts', 'ws-console-rights.mts', 'ws-k8s-exec.mts', 'ws-proxy.mts'])
    const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8')
    const deb = readFileSync(path.join(ROOT, '../packaging/deb/build.sh'), 'utf8')
    for (const f of wanted) {
      expect(dockerfile).toContain(`/app/${f} ./${f}`)
      expect(deb).toContain(` ${f} `)
    }
  })
})
