/**
 * The kubectl relay of start.js (frontend/k8s-relay.mts), over real sockets:
 * a fake orchestrator records what reaches it, the app's verdict is a stub.
 * Loaded by Node itself, as start.mts does.
 */
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const relayModule = nodeRequire(path.resolve(__dirname, '../../../../k8s-relay.mts'))

type Seen = { method: string; url: string; raw: string[]; body: string }

let orchestrator: http.Server
let front: http.Server
let seen: Seen[]
let frontPort: number
let verdict: { ok: boolean; identity?: string; cacheMs?: number; status?: number; reason?: string; message?: string }
let asks: ReturnType<typeof vi.fn>
/** Every socket opened, upgraded ones included (a server forgets those): destroyed after each test. */
let sockets: net.Socket[]
/** What the client sent after an upgrade the orchestrator refused. */
let leaked: string[]

const listen = (s: http.Server) => new Promise<number>(resolve => s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)))

beforeEach(async () => {
  seen = []
  sockets = []
  leaked = []
  verdict = { ok: true, identity: 'v1.payload.mac', cacheMs: 30_000 }
  orchestrator = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, raw: req.rawHeaders, body })
      if (req.url!.includes('watch=true')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.write('{"type":"ADDED"}\n')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Upstream': 'yes', 'audit-id': 'a-1', Warning: '299 - "deprecated"', 'Set-Cookie': 'pc=1', 'Content-Security-Policy': "default-src 'self'" })
      res.end('{"kind":"PodList"}')
    })
  })
  orchestrator.on('upgrade', (req, socket) => {
    seen.push({ method: req.method!, url: req.url!, raw: req.rawHeaders, body: '' })
    if (req.url!.includes('refuse')) {
      // Kept open on purpose: whatever reaches it would be a request without a token.
      socket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: 4\r\n\r\n{"x"')
      socket.on('data', d => leaked.push(String(d)))
      return
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: SPDY/3.1\r\nSet-Cookie: pc=1\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', d => socket.write(`echo:${d}`))
  })
  orchestrator.on('connection', s => sockets.push(s))
  const orchPort = await listen(orchestrator)
  asks = vi.fn(async (_url: string, init: { body: string; headers: Record<string, string> }) => ({
    ok: true, json: async () => verdict, _init: init,
  }))
  const relay = relayModule.createK8sRelay({
    internalApiUrl: 'http://app.invalid',
    internalHeaders: { 'X-Internal-Caller': 'proxcenter-ws-proxy', 'X-Internal-Secret': 's3cret' },
    orchestratorUrl: `http://127.0.0.1:${orchPort}`,
    apiKey: 'orch-key',
    fetchImpl: asks,
  })
  front = http.createServer((req, res) => { void relay.handleRequest(req, res) })
  front.on('upgrade', (req, socket, head) => { void relay.handleUpgrade(req, socket, head) })
  front.on('connection', s => sockets.push(s))
  frontPort = await listen(front)
})

afterEach(async () => {
  for (const s of sockets) s.destroy()
  await new Promise(r => front.close(r))
  await new Promise(r => orchestrator.close(r))
})

function call(pathname: string, headers: Record<string, string | string[]> = {}, method = 'GET', body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: frontPort, path: pathname, method, headers }, res => {
      let b = ''
      res.on('data', c => { b += c })
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: b }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

const values = (raw: string[], name: string) => {
  const out: string[] = []
  for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === name.toLowerCase()) out.push(raw[i + 1])
  return out
}

const TOKEN = `pxck_${'a'.repeat(43)}`

describe('k8s-relay.mts: plain calls', () => {
  it('asks the app about the token, then forwards with the identity and the API key, the client credential stripped', async () => {
    const r = await call('/k8s-relay/c1/api/v1/pods?limit=5', {
      Authorization: `Bearer ${TOKEN}`, 'Impersonate-User': 'system:admin', 'Impersonate-Group': 'system:masters',
      'X-Forwarded-For': '6.6.6.6', 'X-API-Key': 'stolen', Cookie: 'a=b', Accept: 'application/json',
    })
    expect(r.status).toBe(200)
    expect(r.body).toBe('{"kind":"PodList"}')
    // Only what kubectl uses comes back: no cookie set on ProxCenter's origin, nothing unknown.
    expect(r.headers['audit-id']).toBe('a-1')
    expect(r.headers.warning).toBe('299 - "deprecated"')
    expect(r.headers['set-cookie']).toBeUndefined()
    expect(r.headers['x-upstream']).toBeUndefined()
    const [ask] = asks.mock.calls
    expect(ask[0]).toBe('http://app.invalid/api/internal/k8s-relay/authorize')
    expect(ask[1].headers['X-Internal-Secret']).toBe('s3cret')
    // A client on the same host is a reverse proxy there: the address it forwards is the client's.
    expect(JSON.parse(ask[1].body)).toEqual({ token: TOKEN, clusterId: 'c1', clientIp: '6.6.6.6' })
    const got = seen[0]
    expect(got.url).toBe('/k8s-relay/c1/api/v1/pods?limit=5')
    expect(values(got.raw, 'X-Pxc-Relay-Identity')).toEqual(['v1.payload.mac'])
    expect(values(got.raw, 'X-API-Key')).toEqual(['orch-key'])
    for (const h of ['Authorization', 'Impersonate-User', 'Impersonate-Group', 'X-Forwarded-For', 'Cookie']) expect(values(got.raw, h)).toEqual([])
    expect(values(got.raw, 'Accept')).toEqual(['application/json'])
  })

  it('sandboxes every answer: what a cluster serves through the relay never runs as a page of ProxCenter', async () => {
    const relayed = await call('/k8s-relay/c1/api/v1/namespaces/n/services/web/proxy/', { Authorization: `Bearer ${TOKEN}` })
    expect(relayed.status).toBe(200)
    // The relay's own policy, not the one the cluster sent.
    expect(relayed.headers['content-security-policy']).toBe('sandbox')
    expect(relayed.headers['x-content-type-options']).toBe('nosniff')

    const noToken = await call('/k8s-relay/c1/api/v1/pods')
    expect(noToken.status).toBe(401)
    expect(noToken.headers['content-security-policy']).toBe('sandbox')
    expect(noToken.headers['x-content-type-options']).toBe('nosniff')

    const outside = await call('/k8s-relay/c1/metrics', { Authorization: `Bearer ${TOKEN}` })
    expect(outside.status).toBe(404)
    expect(outside.headers['content-security-policy']).toBe('sandbox')
  })

  it('streams the body both ways (apply, watch)', async () => {
    const r = await call('/k8s-relay/c1/api/v1/namespaces/a/configmaps', { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, 'POST', '{"kind":"ConfigMap"}')
    expect(r.status).toBe(200)
    expect(seen[0].method).toBe('POST')
    expect(seen[0].body).toBe('{"kind":"ConfigMap"}')
    const first = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: frontPort, path: '/k8s-relay/c1/api/v1/pods?watch=true', headers: { Authorization: `Bearer ${TOKEN}` } }, res => {
        res.once('data', c => { resolve(String(c)); req.destroy() })
      })
      req.on('error', reject)
      req.end()
    })
    expect(first).toBe('{"type":"ADDED"}\n')
  })

  /** One plain call written by hand, its body sent in chunks after its head. */
  function chunked(method: string, body: string, url = '/k8s-relay/c1/api/v1/pods') {
    return new Promise<string>((resolve, reject) => {
      const s = net.connect(frontPort, '127.0.0.1')
      sockets.push(s)
      let out = ''
      s.on('data', d => { out += String(d) })
      s.on('error', reject)
      s.on('close', () => resolve(out))
      s.write(`${method} ${url} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n`)
      setTimeout(() => s.write(`${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n`), 50)
    })
  }

  it.each(['GET', 'DELETE', 'OPTIONS', 'POST', 'PATCH'])('keeps the body of a %s without a length a body: the orchestrator sees one call', async method => {
    const inner = 'POST /api/v1/other HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n'
    const answer = await chunked(method, inner)

    expect(answer).toMatch(/^HTTP\/1\.1 200 /)
    expect(seen.map(s => [s.method, s.url, s.body])).toEqual([[method, '/k8s-relay/c1/api/v1/pods', inner]])
    expect(values(seen[0].raw, 'Transfer-Encoding')).toEqual(['chunked'])
  })

  it('opens a connection to the orchestrator for each call and never leaves it open for the next', async () => {
    const opened = vi.fn()
    orchestrator.on('connection', opened)
    const auth = { Authorization: `Bearer ${TOKEN}` }
    await call('/k8s-relay/c1/version', auth)
    await call('/k8s-relay/c1/version', auth)

    expect(opened).toHaveBeenCalledTimes(2)
    expect(values(seen[0].raw, 'Connection')).toEqual(['close'])
  })

  it('reuses a verdict while it is fresh, and asks again for another token or cluster', async () => {
    await call('/k8s-relay/c1/api', { Authorization: `Bearer ${TOKEN}` })
    await call('/k8s-relay/c1/apis', { Authorization: `Bearer ${TOKEN}` })
    expect(asks).toHaveBeenCalledTimes(1)
    await call('/k8s-relay/c2/api', { Authorization: `Bearer ${TOKEN}` })
    await call('/k8s-relay/c1/api', { Authorization: `Bearer pxck_${'b'.repeat(43)}` })
    expect(asks).toHaveBeenCalledTimes(3)
  })

  it('answers a refusal as a Kubernetes Status, never forwards it, and does not cache it', async () => {
    verdict = { ok: false, status: 403, reason: 'Forbidden', message: 'relay off' }
    const r = await call('/k8s-relay/c1/api', { Authorization: `Bearer ${TOKEN}` })
    expect(r.status).toBe(403)
    expect(JSON.parse(r.body)).toMatchObject({ kind: 'Status', code: 403, reason: 'Forbidden', message: 'relay off' })
    await call('/k8s-relay/c1/api', { Authorization: `Bearer ${TOKEN}` })
    expect(asks).toHaveBeenCalledTimes(2)
    expect(seen).toEqual([])
  })

  it('refuses without asking: no token, an API token, another credential, a bad cluster id', async () => {
    for (const [headers, code] of [
      [{}, 401],
      [{ Authorization: 'Bearer pxc_apitoken' }, 401],
      [{ Authorization: 'Basic dTpw' }, 401],
    ] as const) {
      expect((await call('/k8s-relay/c1/api', headers as Record<string, string>)).status).toBe(code)
    }
    expect((await call('/k8s-relay/../etc/api', { Authorization: `Bearer ${TOKEN}` })).status).toBe(404)
    expect((await call('/k8s-relay/c1%2Fx/api', { Authorization: `Bearer ${TOKEN}` })).status).toBe(404)
    expect(asks).not.toHaveBeenCalled()
    expect(seen).toEqual([])
  })

  it('refuses when the app does not answer', async () => {
    asks.mockRejectedValueOnce(new Error('down'))
    const r = await call('/k8s-relay/c1/api', { Authorization: `Bearer ${TOKEN}` })
    expect(r.status).toBe(502)
    expect(seen).toEqual([])
  })
})

describe('k8s-relay.mts: upgrades', () => {
  function upgrade(extra: string, pod = 'p', after = '') {
    return new Promise<{ head: string; sock: net.Socket }>((resolve, reject) => {
      const sock = net.connect(frontPort, '127.0.0.1', () => {
        sock.write(`POST /k8s-relay/c1/api/v1/namespaces/a/pods/${pod}/exec?command=sh HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: SPDY/3.1\r\n${extra}X-Stream-Protocol-Version: v4.channel.k8s.io\r\nX-Stream-Protocol-Version: v3.channel.k8s.io\r\n\r\n${after}`)
      })
      let buf = ''
      sock.on('data', d => {
        buf += d
        if (buf.includes('\r\n\r\n')) { sock.removeAllListeners('data'); resolve({ head: buf, sock }) }
      })
      sock.on('error', reject)
    })
  }

  it('tunnels an upgrade (SPDY) with its repeated headers kept apart, the identity added and the credential stripped', async () => {
    const { head, sock } = await upgrade(`Authorization: Bearer ${TOKEN}\r\nImpersonate-Group: system:masters\r\n`)
    expect(head.startsWith('HTTP/1.1 101')).toBe(true)
    expect(head).toContain('Upgrade: SPDY/3.1\r\n')
    expect(head).not.toMatch(/set-cookie/i)
    const got = seen[0]
    expect(got.url).toBe('/k8s-relay/c1/api/v1/namespaces/a/pods/p/exec?command=sh')
    expect(values(got.raw, 'X-Stream-Protocol-Version')).toEqual(['v4.channel.k8s.io', 'v3.channel.k8s.io'])
    expect(values(got.raw, 'Upgrade')).toEqual(['SPDY/3.1'])
    expect(values(got.raw, 'X-Pxc-Relay-Identity')).toEqual(['v1.payload.mac'])
    expect(values(got.raw, 'Authorization')).toEqual([])
    expect(values(got.raw, 'Impersonate-Group')).toEqual([])
    const echoed = await new Promise<string>(resolve => { sock.once('data', d => resolve(String(d))); sock.write('ping') })
    expect(echoed).toBe('echo:ping')
    sock.destroy()
  })

  it('writes the Connection header of an upgrade itself, whatever the client named in its own', async () => {
    const s = net.connect(frontPort, '127.0.0.1')
    sockets.push(s)
    s.write(`GET /k8s-relay/c1/api/v1/namespaces/a/pods/b/exec HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: Upgrade, Impersonate-User, Impersonate-Group\r\nUpgrade: SPDY/3.1\r\n\r\n`)
    await vi.waitFor(() => expect(seen).toHaveLength(1))

    expect(values(seen[0].raw, 'Connection')).toEqual(['Upgrade'])
    expect(values(seen[0].raw, 'Upgrade')).toEqual(['SPDY/3.1'])
  })

  it('ends the connection on an upgrade the orchestrator refuses: a request pipelined behind it never reaches it', async () => {
    const { head, sock } = await upgrade(`Authorization: Bearer ${TOKEN}\r\n`, 'refuse', 'GET /api/v1/settings HTTP/1.1\r\nHost: x\r\n\r\n')
    expect(head.startsWith('HTTP/1.1 403')).toBe(true)
    sock.write('GET /api/v1/more HTTP/1.1\r\nHost: x\r\n\r\n')
    await new Promise(r => setTimeout(r, 150))
    expect(seen).toHaveLength(1)
    expect(leaked).toEqual([])
    sock.destroy()
  })

  it('holds what the client sends before the 101, then delivers it', async () => {
    const { head, sock } = await upgrade(`Authorization: Bearer ${TOKEN}\r\n`, 'p', 'early')
    expect(head.startsWith('HTTP/1.1 101')).toBe(true)
    const rest = head.slice(head.indexOf('\r\n\r\n') + 4)
    const echoed = rest || await new Promise<string>(resolve => sock.once('data', d => resolve(String(d))))
    expect(echoed).toBe('echo:early')
    sock.destroy()
  })

  it('refuses an upgrade without a relay token with a Status, nothing forwarded', async () => {
    const { head, sock } = await upgrade('')
    expect(head.startsWith('HTTP/1.1 401')).toBe(true)
    sock.destroy()
    expect(seen).toEqual([])
  })
})

describe('k8s-relay.mts: helpers', () => {
  it('takes the client address from the socket, or from a proxy on the same host (X-Real-IP, else the last X-Forwarded-For)', () => {
    const req = (remote: string, headers: Record<string, string> = {}) => ({ socket: { remoteAddress: remote }, headers })
    expect(relayModule.clientIp(req('10.0.0.5', { 'x-real-ip': '1.2.3.4' }))).toBe('10.0.0.5')
    expect(relayModule.clientIp(req('::ffff:10.0.0.5'))).toBe('10.0.0.5')
    expect(relayModule.clientIp(req('127.0.0.1', { 'x-real-ip': '1.2.3.4', 'x-forwarded-for': '6.6.6.6, 7.7.7.7' }))).toBe('1.2.3.4')
    expect(relayModule.clientIp(req('127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 7.7.7.7' }))).toBe('7.7.7.7')
    expect(relayModule.clientIp(req('127.0.0.1', { 'x-forwarded-for': 'junk' }))).toBe('127.0.0.1')
  })

  it('behind the HAProxy of an HA node, takes the address HAProxy announced, whatever the client claims', async () => {
    const proxyRelay = nodeRequire(path.resolve(__dirname, '../../../../proxy-relay.mts'))
    const seenIps: string[] = []
    const policy: { proxies: number | undefined } = { proxies: 1 }
    const relay = relayModule.createK8sRelay({
      internalApiUrl: 'http://app.invalid', internalHeaders: {}, orchestratorUrl: 'http://127.0.0.1:1', apiKey: '',
      trustedProxies: async () => policy.proxies,
      fetchImpl: async (_url: string, init: { body: string }) => {
        seenIps.push(JSON.parse(init.body).clientIp)
        return { ok: true, json: async () => ({ ok: false, status: 401, reason: 'Unauthorized', message: 'no' }) }
      },
    })
    const server = http.createServer((req, res) => { proxyRelay.stampForwardedFor(req); void relay.handleRequest(req, res) })
    await listen(server)
    const haproxy = await proxyRelay.openRelay(0, () => server)
    const ask = (peer: string, headers: string) => new Promise<void>(resolve => {
      const s = net.connect(haproxy.port, '127.0.0.1', () => {
        s.write(Buffer.concat([
          Buffer.from('0d0a0d0a000d0a515549540a2111000c', 'hex'), Buffer.from(peer.split('.').map(Number)), Buffer.from([10, 0, 0, 1, 1, 1, 1, 187]),
          Buffer.from(`GET /k8s-relay/c1/api HTTP/1.1\r\nHost: x\r\nConnection: close\r\nAuthorization: Bearer ${TOKEN}\r\n${headers}\r\n`),
        ]))
      })
      s.resume()
      s.on('close', () => resolve())
    })
    const forged = 'X-Real-IP: 6.6.6.6\r\nX-Forwarded-For: 7.7.7.7\r\n'
    await ask('192.0.2.7', forged)
    await ask('192.0.2.7', '')
    policy.proxies = undefined
    await ask('192.0.2.7', forged)
    policy.proxies = 0
    await ask('192.0.2.7', forged)
    // A reverse proxy in front of the node, counted by the policy.
    policy.proxies = 2
    await ask('10.0.0.9', 'X-Forwarded-For: 6.6.6.6, 198.51.100.4\r\n')
    await ask('10.0.0.9', '')
    await ask('10.0.0.9', 'X-Forwarded-For: junk\r\n')
    // A reverse proxy on the node itself.
    policy.proxies = 1
    await ask('127.0.0.1', 'X-Real-IP: 198.51.100.4\r\n')
    server.close()
    await haproxy.close()
    expect(seenIps).toEqual(['192.0.2.7', '192.0.2.7', '192.0.2.7', '192.0.2.7', '198.51.100.4', '10.0.0.9', '10.0.0.9', '198.51.100.4'])
  })

  it('drops the cookies of an upgrade answer, its status line, other headers and following bytes kept', () => {
    const head = Buffer.from('HTTP/1.1 403 Forbidden\r\nset-cookie: a=1\r\nContent-Length: 2\r\nSet-Cookie2 : b=2\r\n\r\nok')
    expect(relayModule.upgradeAnswerHead(head).toString()).toBe('HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\n\r\nok')
  })

  it('knows its paths', () => {
    expect(relayModule.isRelayPath('/k8s-relay/c1/api?x=1')).toBe(true)
    expect(relayModule.isRelayPath('/k8s-relayx/c1')).toBe(false)
    expect(relayModule.parsePath('/k8s-relay/abc_D-9/api')).toEqual({ clusterId: 'abc_D-9' })
    expect(relayModule.parsePath('/k8s-relay//api')).toEqual({ clusterId: null })
    expect(relayModule.parsePath('/api')).toBeNull()
    for (const p of ['/k8s-relay/c1', '/k8s-relay/c1/v3/tokens', '/k8s-relay/c1/k8s/clusters/x/api', '/k8s-relay/c1/api/../../v3',
      '/k8s-relay/c1/api/%2e%2e/v3', '/k8s-relay/c1/api%2Fv1', '/k8s-relay/c1//api', '/k8s-relay/c1/api//v1', '/k8s-relay/c1/api/%zz']) {
      expect(relayModule.parsePath(p)).toEqual({ clusterId: 'c1', refusedPath: true })
    }
    for (const p of ['/k8s-relay/c1/api', '/k8s-relay/c1/apis/', '/k8s-relay/c1/version?timeout=32s', '/k8s-relay/c1/openapi/v3', '/k8s-relay/c1/readyz']) {
      expect(relayModule.parsePath(p)).toEqual({ clusterId: 'c1' })
    }
  })

  it('answers 404 for a path outside the Kubernetes API, without asking about the token', async () => {
    const r = await call('/k8s-relay/c1/v3/tokens', { Authorization: `Bearer ${TOKEN}` }, 'POST')
    expect(r.status).toBe(404)
    expect(JSON.parse(r.body)).toMatchObject({ kind: 'Status', reason: 'NotFound' })
    expect(asks).not.toHaveBeenCalled()
    expect(seen).toEqual([])
  })

  it('refuses everything without an orchestrator (Community)', async () => {
    const relay = relayModule.createK8sRelay({ internalApiUrl: 'http://x', internalHeaders: {}, orchestratorUrl: '', apiKey: '', fetchImpl: asks })
    const res = { writeHead: vi.fn(), end: vi.fn() }
    await relay.handleRequest({ url: '/k8s-relay/c1/api', headers: { authorization: `Bearer ${TOKEN}` }, socket: {}, resume: vi.fn() }, res)
    expect(res.writeHead).toHaveBeenCalledWith(503, expect.anything())
    expect(asks).not.toHaveBeenCalled()
  })

  it('checks at most 120 refused tokens a minute per client address (an IPv6 one by its /64), others untouched, the count starting again after the window', async () => {
    let clock = 1_000_000
    const good = `pxck_${'g'.repeat(43)}`
    const answer = vi.fn(async (_u: string, init: { body: string }) => {
      const ok = JSON.parse(init.body).token === good
      return { ok: true, json: async () => (ok ? { ok: true, identity: 'v1.x.y', cacheMs: 30_000 } : { ok: false, status: 401, reason: 'Unauthorized', message: 'no' }) }
    })
    const relay = relayModule.createK8sRelay({
      internalApiUrl: 'http://x', internalHeaders: {}, orchestratorUrl: 'http://127.0.0.1:9', apiKey: '', fetchImpl: answer, now: () => clock,
    })
    const call = async (token: string, ip: string) => {
      const res = { writeHead: vi.fn(), end: vi.fn(), statusCode: 0, setHeader: vi.fn(), flushHeaders: vi.fn(), on: vi.fn() }
      const req = { url: '/k8s-relay/c1/api', method: 'GET', headers: { authorization: `Bearer ${token}` }, rawHeaders: [], socket: { remoteAddress: ip }, resume: vi.fn(), pipe: vi.fn() }
      await relay.handleRequest(req, res)
      return res.writeHead.mock.calls[0]?.[0] ?? 'forwarded'
    }
    const bad = (n: number) => `pxck_${String(n).padStart(43, 'a')}`
    // The token of a user of the address, accepted before anyone tries tokens from it.
    expect(await call(good, '6.6.6.6')).toBe('forwarded')
    for (let i = 0; i < 120; i++) expect(await call(bad(i), '6.6.6.6')).toBe(401)
    expect(await call(bad(120), '6.6.6.6')).toBe(429)
    expect(answer).toHaveBeenCalledTimes(121)
    // Its verdict expired, the user's token is still checked: the cap is for unknown ones.
    clock += 31_000
    expect(await call(good, '6.6.6.6')).toBe('forwarded')
    // Another address is not held back by the first one.
    expect(await call(bad(121), '7.7.7.7')).toBe(401)
    clock += 60_000
    expect(await call(bad(122), '6.6.6.6')).toBe(401)
    // An IPv6 client counts by its /64, whichever address of it it uses.
    for (let i = 0; i < 120; i++) expect(await call(bad(200 + i), `2001:db8:0:1::${(i + 1).toString(16)}`)).toBe(401)
    expect(await call(bad(400), '2001:db8:0:1:ffff::9')).toBe(429)
    expect(await call(bad(401), '2001:db8:0:2::1')).toBe(401)
  })

  it('asks again at the next call once told to forget, a check under way included', async () => {
    let release = () => {}
    let ok = true
    const answer = vi.fn(async () => {
      const now = ok
      await new Promise<void>(r => { release = r })
      return { ok: true, json: async () => (now ? { ok: true, identity: 'v1.x.y', cacheMs: 30_000 } : { ok: false, status: 401, reason: 'Unauthorized', message: 'no' }) }
    })
    const relay = relayModule.createK8sRelay({ internalApiUrl: 'http://x', internalHeaders: {}, orchestratorUrl: 'http://127.0.0.1:9', apiKey: '', fetchImpl: answer })
    const call = async () => {
      const asked = answer.mock.calls.length
      const res = { writeHead: vi.fn(), end: vi.fn(), statusCode: 0, setHeader: vi.fn(), flushHeaders: vi.fn(), on: vi.fn() }
      const done = relay.handleRequest({ url: '/k8s-relay/c1/api', method: 'GET', headers: { authorization: `Bearer ${TOKEN}` }, rawHeaders: [], socket: { remoteAddress: '6.6.6.6' }, resume: vi.fn(), pipe: vi.fn() }, res)
      await new Promise(r => setTimeout(r, 5))
      return { asked: answer.mock.calls.length - asked, code: async () => { release(); await done; return res.writeHead.mock.calls[0]?.[0] ?? 'forwarded' } }
    }
    const first = await call()
    expect(await first.code()).toBe('forwarded')
    expect((await call()).asked).toBe(0)

    relay.forget()
    const second = await call()
    expect(second.asked).toBe(1)
    // The tenant is disabled while this answer is on its way: it is not kept.
    ok = false
    relay.forget()
    await second.code()
    const third = await call()
    expect(third.asked).toBe(1)
    expect(await third.code()).toBe(401)
  })

  it('counts the tokens being checked: calls sent at once do not pass the cap together', async () => {
    verdict = { ok: false, status: 401, reason: 'Unauthorized', message: 'no' }
    asks.mockImplementation(async () => {
      await new Promise(r => setTimeout(r, 40))
      return { ok: true, json: async () => verdict }
    })
    const codes = await Promise.all(Array.from({ length: 300 }, (_, i) =>
      call('/k8s-relay/c1/version', { Authorization: `Bearer pxck_${String(i).padStart(43, 'b')}` }).then(r => r.status)))

    expect(asks.mock.calls.length).toBeLessThanOrEqual(120)
    expect(codes.filter(c => c === 429).length).toBeGreaterThanOrEqual(180)
  })

  it('counts an IPv6 address by its /64, any other by itself', () => {
    expect(relayModule.addressKey('6.6.6.6')).toBe('6.6.6.6')
    expect(relayModule.addressKey('2001:DB8:0:1::5')).toBe('2001:db8:0:1::/64')
    expect(relayModule.addressKey('2001:db8:0000:0001:1:2:3:4')).toBe('2001:db8:0:1::/64')
    expect(relayModule.addressKey('::1')).toBe('0:0:0:0::/64')
    expect(relayModule.addressKey('fe80::')).toBe('fe80:0:0:0::/64')
  })
})
