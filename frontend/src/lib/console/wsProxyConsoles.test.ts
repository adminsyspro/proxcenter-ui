/**
 * The administrators' consoles through ws-proxy.mts: noVNC and SPICE, between
 * a real browser socket and a fake Proxmox. What each side receives, in which
 * order, and with which code the browser is closed.
 */
import { createRequire } from 'node:module'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { generateSelfSigned } from '@/lib/tls/selfSigned'

const nodeRequire = createRequire(import.meta.url)
const WS_PROXY = path.join(path.resolve(__dirname, '..', '..', '..'), 'ws-proxy.mts')
// ws ships no types and @types/ws is not a dependency: load it untyped.
const { WebSocket, WebSocketServer } = nodeRequire('ws')
const { EventEmitter } = nodeRequire('node:events')

// ws-proxy.mts loads the frontend .env at require time: keep what it adds out of the other test files.
const ENV_BEFORE = { ...process.env }
const REAL_FETCH = globalThis.fetch
let proxy: any
let cert: { certPem: string; keyPem: string }

beforeAll(async () => {
  proxy = nodeRequire(WS_PROXY)
  cert = await generateSelfSigned({ commonName: 'pve1.test', sanNames: ['pve1.test'] })
}, 60_000)

afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in ENV_BEFORE)) delete process.env[key]
  Object.assign(process.env, ENV_BEFORE)
})

const cleanups: Array<() => void> = []
/** What the consume route answers; the calls ws-proxy makes to Next are in `asked`. */
let consume: () => Response | Promise<Response>
let asked: Array<{ url: string; body: any }>

beforeEach(() => {
  asked = []
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    asked.push({ url: String(url), body: JSON.parse(init.body) })
    return consume()
  }) as any
})

afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop()
  globalThis.fetch = REAL_FETCH
  // An administrator's console is none of the VDI's business, whatever became of it.
  expect(asked.filter(a => a.url.includes('/api/internal/vdi/'))).toEqual([])
})

const answers = (session: Record<string, unknown>) => () => new Response(JSON.stringify(session), { status: 200 })
const portOf = (server: any) => server.address().port as number
/** A port of this machine nobody listens on. */
async function deadPort() {
  const server = net.createServer()
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = portOf(server)
  await new Promise<void>(r => server.close(() => r()))
  return port
}

/** The server of start.mts, in front of ws-proxy. */
async function startProxy() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', maxPayload: proxy.WS_MAX_PAYLOAD_BYTES })
  await new Promise<void>(r => wss.on('listening', () => r()))
  wss.on('connection', (ws: any, req: any) => { void proxy.handleWsConnection(ws, req) })
  cleanups.push(() => { for (const c of wss.clients) c.terminate(); wss.close() })
  return portOf(wss)
}

/** A browser on `target`: `got` is what it received, `closed` how it was closed. */
async function browser(target: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${await startProxy()}${target}`)
  cleanups.push(() => ws.terminate())
  const got: Buffer[] = []
  ws.on('message', (d: Buffer) => got.push(d))
  ws.on('error', () => {})
  const closed = new Promise<{ code: number; reason: string }>(r => ws.on('close', (code: number, reason: Buffer) => r({ code, reason: reason.toString() })))
  await new Promise<void>(r => ws.on('open', () => r()))
  return { ws, got, closed, text: () => Buffer.concat(got).toString() }
}

/** A browser socket as ws-proxy sees it, for what a real one does not do on demand. */
function fakeBrowser() {
  const ws: any = new EventEmitter()
  ws.readyState = WebSocket.OPEN
  ws.send = vi.fn()
  ws.close = vi.fn((code?: number, reason?: string) => { ws.readyState = WebSocket.CLOSED; ws.closedWith = { code, reason }; ws.emit('close') })
  return ws
}

describe('the noVNC console of an administrator', () => {
  /** Proxmox's vncwebsocket; `hold` keeps the upgrade waiting until it is released. */
  async function fakePve(hold?: Promise<void>) {
    const links: Array<{ url: string; headers: any; protocol: string; sock: any; got: Buffer[]; closed: Promise<number> }> = []
    const wss = new WebSocketServer({
      port: 0, host: '127.0.0.1',
      verifyClient: (_info: unknown, done: (ok: boolean) => void) => { void (hold ?? Promise.resolve()).then(() => done(true)) },
    })
    await new Promise<void>(r => wss.on('listening', () => r()))
    wss.on('connection', (sock: any, req: any) => {
      const got: Buffer[] = []
      sock.on('message', (d: Buffer) => got.push(d))
      links.push({ url: req.url, headers: req.headers, protocol: sock.protocol, sock, got, closed: new Promise(r => sock.on('close', (code: number) => r(code))) })
    })
    cleanups.push(() => { for (const c of wss.clients) c.terminate(); wss.close() })
    return { links, session: { baseUrl: `http://127.0.0.1:${portOf(wss)}`, apiToken: 'root@pam!t=secret', insecure: true, port: 5900, ticket: 'PVEVNC:a/b', node: 'pve1', type: 'qemu', vmid: '100' } }
  }

  it('trades its id for the ticket, and opens the vncwebsocket of the guest with the token', async () => {
    const pve = await fakePve()
    consume = answers(pve.session)
    await browser('/ws/console/cs-1')
    await vi.waitFor(() => expect(pve.links).toHaveLength(1))
    expect(asked).toEqual([{ url: expect.stringMatching(/^http:\/\/localhost:\d+\/api\/internal\/console\/consume$/), body: { sessionId: 'cs-1' } }])
    expect(pve.links[0]).toMatchObject({
      url: '/api2/json/nodes/pve1/qemu/100/vncwebsocket?port=5900&vncticket=PVEVNC%3Aa%2Fb',
      protocol: 'binary',
      headers: { origin: pve.session.baseUrl, authorization: 'PVEAPIToken=root@pam!t=secret' },
    })
  })

  it('carries the bytes both ways, in order', async () => {
    const pve = await fakePve()
    consume = answers(pve.session)
    const b = await browser('/ws/console/cs-1')
    await vi.waitFor(() => expect(pve.links).toHaveLength(1))
    for (const part of ['RFB 003.008\n', Buffer.from([0, 255, 1])]) pve.links[0].sock.send(part)
    await vi.waitFor(() => expect(Buffer.concat(b.got)).toEqual(Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([0, 255, 1])])))
    // Proxmox's bytes came through, so the proxy's own link to it is open: nothing sent now is dropped.
    for (const part of ['one', 'two', 'three']) b.ws.send(Buffer.from(part))
    await vi.waitFor(() => expect(pve.links[0].got.map(String)).toEqual(['one', 'two', 'three']))
  })

  it('keeps nothing of what the browser sends before Proxmox answers: a VNC server speaks first', async () => {
    let release!: () => void
    const pve = await fakePve(new Promise<void>(r => { release = r }))
    consume = answers(pve.session)
    const ws = fakeBrowser()
    await proxy.handleWsConnection(ws, { url: '/ws/console/cs-1', headers: {} })
    ws.emit('message', Buffer.from('early'), true)
    release()
    await vi.waitFor(() => expect(pve.links).toHaveLength(1))
    pve.links[0].sock.send('RFB')
    await vi.waitFor(() => expect(ws.send).toHaveBeenCalled())
    ws.emit('message', Buffer.from('late'), true)
    await vi.waitFor(() => expect(pve.links[0].got.map(String)).toEqual(['late']))
    ws.close()
    await pve.links[0].closed
  })

  it('closes Proxmox when the browser leaves', async () => {
    const pve = await fakePve()
    consume = answers(pve.session)
    const b = await browser('/ws/console/cs-1')
    await vi.waitFor(() => expect(pve.links).toHaveLength(1))
    pve.links[0].sock.send('RFB')
    await vi.waitFor(() => expect(b.text()).toBe('RFB'))
    b.ws.close(1000)
    expect(await pve.links[0].closed).toBe(1005)
  })

  it('closes Proxmox when the browser socket fails', async () => {
    const pve = await fakePve()
    consume = answers(pve.session)
    const ws = fakeBrowser()
    await proxy.handleWsConnection(ws, { url: '/ws/console/cs-1', headers: {} })
    await vi.waitFor(() => expect(pve.links).toHaveLength(1))
    pve.links[0].sock.send('RFB')
    await vi.waitFor(() => expect(ws.send).toHaveBeenCalled())
    ws.emit('error', new Error('reset'))
    expect(await pve.links[0].closed).toBe(1005)
  })

  it.each([1000, 1011])('closes the browser without a code of its own when Proxmox closes in %i', async (code) => {
    const pve = await fakePve()
    consume = answers(pve.session)
    const b = await browser('/ws/console/cs-1')
    await vi.waitFor(() => expect(pve.links).toHaveLength(1))
    pve.links[0].sock.close(code, 'vm stopped')
    expect(await b.closed).toEqual({ code: 1005, reason: '' })
  })

  it('closes the browser in 4003 when Proxmox cannot be reached', async () => {
    consume = answers({ baseUrl: `http://127.0.0.1:${await deadPort()}`, port: 5900, ticket: 't', node: 'pve1', type: 'qemu', vmid: '100' })
    expect(await (await browser('/ws/console/cs-1')).closed).toEqual({ code: 4003, reason: 'Proxmox connection error' })
  })

  it.each([
    ['its id is unknown or used', () => new Response('{"error":"Session not found/expired"}', { status: 404 }), 4001, 'Session not found or expired'],
    ['the answer lacks the ticket', answers({ baseUrl: 'http://127.0.0.1:1', port: 5900 }), 4002, 'Invalid session data'],
    ['Next does not answer', () => Promise.reject(new Error('down')), 4004, 'Internal error'],
  ])('closes the browser when %s', async (_why, answer, code, reason) => {
    consume = answer
    expect(await (await browser('/ws/console/cs-1')).closed).toEqual({ code, reason })
  })

  it('opens nothing on Proxmox for a browser that left while its id was traded', async () => {
    const pve = await fakePve()
    const ws = fakeBrowser()
    consume = () => { ws.close(1001, ''); return answers(pve.session)() }
    await proxy.handleWsConnection(ws, { url: '/ws/console/cs-1', headers: {} })
    await new Promise(r => setTimeout(r, 150))
    expect(pve.links).toHaveLength(0)
  })
})

describe('the SPICE console of an administrator', () => {
  type Link = { connect: string; got: Buffer[]; tls: tls.TLSSocket | null; closed: Promise<void> }

  /** Proxmox's spiceproxy on 3128: HTTP CONNECT, then TLS. `hold` delays its answer to the CONNECT. */
  async function fakeSpice({ status = '200 OK', hold }: { status?: string; hold?: Promise<void> } = {}) {
    const links: Link[] = []
    const server = net.createServer((sock) => {
      const link: Link = { connect: '', got: [], tls: null, closed: new Promise(r => sock.on('close', () => r())) }
      links.push(link)
      sock.on('error', () => {})
      cleanups.push(() => sock.destroy())
      const onData = (d: Buffer) => {
        link.connect += d.toString()
        if (!link.connect.includes('\r\n\r\n')) return
        sock.removeListener('data', onData)
        void (hold ?? Promise.resolve()).then(() => {
          const secure = status.startsWith('200') ? new tls.TLSSocket(sock, { isServer: true, cert: cert.certPem, key: cert.keyPem }) : null
          secure?.on('error', () => {})
          secure?.on('data', (m: Buffer) => link.got.push(m))
          link.tls = secure
          sock.write(`HTTP/1.1 ${status}\r\n\r\n`)
        })
      }
      sock.on('data', onData)
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => server.close())
    return { links, session: { proxyticket: 'PVESPICE:x', proxyHost: '127.0.0.1', proxyPort: portOf(server), tlsPort: 61000, ca: cert.certPem, hostSubject: 'OU=PVE Cluster Node,O=Proxmox,CN=pve1.test', insecure: true, node: 'pve1', vmid: '100' } }
  }
  const received = (link: Link) => Buffer.concat(link.got).toString()

  it('trades its id, and asks spiceproxy for the guest by its ticket', async () => {
    const pve = await fakeSpice()
    consume = answers(pve.session)
    await browser('/ws/spice/sp-1')
    await vi.waitFor(() => expect(pve.links[0]?.connect).toBe('CONNECT PVESPICE:x:61000 HTTP/1.1\r\nHost: PVESPICE:x:61000\r\n\r\n'))
    expect(asked).toEqual([{ url: expect.stringMatching(/^http:\/\/localhost:\d+\/api\/internal\/spice\/consume$/), body: { sessionId: 'sp-1' } }])
  })

  it('keeps what the browser sends before the tunnel is up, and carries the bytes both ways, in order', async () => {
    let release!: () => void
    const pve = await fakeSpice({ hold: new Promise<void>(r => { release = r }) })
    consume = answers(pve.session)
    const b = await browser('/ws/spice/sp-1')
    for (const part of ['link;', 'mess;']) b.ws.send(Buffer.from(part))
    await vi.waitFor(() => expect(pve.links[0]?.connect).toContain('\r\n\r\n'))
    b.ws.send(Buffer.from('more;'))
    release()
    await vi.waitFor(() => expect(received(pve.links[0])).toBe('link;mess;more;'))
    b.ws.send(Buffer.from('later;'))
    await vi.waitFor(() => expect(received(pve.links[0])).toBe('link;mess;more;later;'))
    pve.links[0].tls!.write('REDQ')
    pve.links[0].tls!.write(Buffer.from([0, 255]))
    await vi.waitFor(() => expect(Buffer.concat(b.got)).toEqual(Buffer.concat([Buffer.from('REDQ'), Buffer.from([0, 255])])))
  })

  it('checks the certificate of the node when the connection asks for it', async () => {
    const pve = await fakeSpice()
    consume = answers({ ...pve.session, insecure: false })
    const b = await browser('/ws/spice/sp-1')
    b.ws.send(Buffer.from('link'))
    await vi.waitFor(() => expect(received(pve.links[0])).toBe('link'))
  })

  it.each([
    ['is not the one of the node', { hostSubject: 'CN=pve2.test' }, 'Upstream error'],
    ['cannot be checked', { ca: undefined }, 'TLS params missing'],
  ])('closes the browser in 4003 when the certificate %s', async (_why, over, reason) => {
    const pve = await fakeSpice()
    consume = answers({ ...pve.session, insecure: false, ...over })
    expect(await (await browser('/ws/spice/sp-1')).closed).toEqual({ code: 4003, reason })
    await pve.links[0].closed
  })

  it('has one link per channel: closing one leaves the others', async () => {
    const pve = await fakeSpice()
    consume = answers(pve.session)
    const channels = []
    for (const name of ['main', 'display', 'inputs']) {
      const b = await browser('/ws/spice/sp-1')
      b.ws.send(Buffer.from(name))
      channels.push(b)
      await vi.waitFor(() => expect(received(pve.links[channels.length - 1])).toBe(name))
    }
    channels[0].ws.close(1000)
    await pve.links[0].closed
    channels[1].ws.send(Buffer.from('+'))
    await vi.waitFor(() => expect(received(pve.links[1])).toBe('display+'))
    expect(channels[2].ws.readyState).toBe(WebSocket.OPEN)
  })

  it('closes the browser in 1000 when Proxmox closes', async () => {
    const pve = await fakeSpice()
    consume = answers(pve.session)
    const b = await browser('/ws/spice/sp-1')
    b.ws.send(Buffer.from('link'))
    await vi.waitFor(() => expect(received(pve.links[0])).toBe('link'))
    pve.links[0].tls!.end()
    expect(await b.closed).toEqual({ code: 1000, reason: '' })
  })

  it('closes the browser in 1011 when its socket fails, and Proxmox with it', async () => {
    const pve = await fakeSpice()
    consume = answers(pve.session)
    const ws = fakeBrowser()
    await proxy.handleWsConnection(ws, { url: '/ws/spice/sp-1', headers: {} })
    await vi.waitFor(() => expect(pve.links[0]?.tls).toBeTruthy())
    ws.emit('error', new Error('reset'))
    expect(ws.closedWith).toEqual({ code: 1011, reason: 'client error' })
    await pve.links[0].closed
  })

  it('closes the browser in 1009 when it sends more than 64 KiB before the tunnel is up', async () => {
    const pve = await fakeSpice({ hold: new Promise<void>(() => {}) })
    consume = answers(pve.session)
    const b = await browser('/ws/spice/sp-1')
    b.ws.send(Buffer.alloc(proxy.SPICE_PREAUTH_BUFFER_MAX_BYTES))
    await vi.waitFor(() => expect(pve.links[0]?.connect).toContain('\r\n\r\n'))
    expect(b.ws.readyState).toBe(WebSocket.OPEN)
    b.ws.send(Buffer.alloc(1))
    expect(await b.closed).toEqual({ code: 1009, reason: 'Pre-auth buffer exceeded' })
    await pve.links[0].closed
  })

  it('closes the browser in 4003 when spiceproxy refuses the ticket, or cannot be reached', async () => {
    const pve = await fakeSpice({ status: '401 invalid ticket' })
    consume = answers(pve.session)
    expect(await (await browser('/ws/spice/sp-1')).closed).toEqual({ code: 4003, reason: 'CONNECT rejected' })
    consume = answers({ ...pve.session, proxyPort: await deadPort() })
    expect(await (await browser('/ws/spice/sp-2')).closed).toEqual({ code: 4003, reason: '3128 unreachable' })
  })

  it.each([
    ['its id is unknown or expired', () => new Response('{"error":"Session not found/expired"}', { status: 404 }), 4001, 'Session not found or expired'],
    ['the answer lacks the ticket', answers({ proxyHost: '127.0.0.1', tlsPort: 61000 }), 4002, 'Invalid session data'],
    ['Next does not answer', () => Promise.reject(new Error('down')), 4004, 'Internal error'],
  ])('closes the browser when %s', async (_why, answer, code, reason) => {
    consume = answer
    expect(await (await browser('/ws/spice/sp-1')).closed).toEqual({ code, reason })
  })
})
