/**
 * The pod terminal relay of the console WebSocket proxy (frontend/ws-k8s-exec.mts):
 * termproxy framing to the Kubernetes exec channels and back, per-user and
 * total limits, idle and maximum duration, and the end report. Loaded by
 * Node itself, as start.mts does; the sockets are fakes.
 */
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const relay = nodeRequire(path.resolve(__dirname, '../../../ws-k8s-exec.mts'))

class FakeSocket extends EventEmitter {
  readyState = 1
  sent: { data: any; opts?: any }[] = []
  closed: { code?: number; reason?: string } | null = null
  terminated = false
  send(data: any, opts?: any) { this.sent.push({ data, opts }) }
  close(code?: number, reason?: string) { this.closed = { code, reason }; this.readyState = 3 }
  terminate() { this.terminated = true; this.readyState = 3 }
}

const conn = (userKey = 'u1') => ({
  endpoint: { ip: [10, 42, 0, 85].join('.'), port: 6443, servername: 'k8s.lab', basePath: '' },
  path: '/api/v1/namespaces/web/pods/shop/exec?container=app&command=sh&stdin=true&stdout=true&stderr=false&tty=true',
  token: 'tok', insecure: false, userKey, auditKey: `audit-${userKey}`,
})

async function open(c: any = conn()) {
  const client = new FakeSocket()
  const upstream = new FakeSocket()
  const report = vi.fn().mockResolvedValue(undefined)
  const connect = vi.fn((_url: string, _protocols: string[], _opts: unknown) => upstream)
  await relay.handleK8sExec(client, 'sess', { consume: async () => c, report, connect, log: { error: () => {} } })
  return { client, upstream, report, connect }
}

beforeEach(() => relay.active.clear())
afterEach(() => vi.useRealTimers())

describe('translateInput', () => {
  it('turns keystrokes into stdin and a resize into channel 4', () => {
    expect(relay.translateInput('0:3:ls\r')).toEqual(Buffer.from([0, ...Buffer.from('ls\r')]))
    expect(relay.translateInput(Buffer.from(['0', '1', ':'].join(':')))).toEqual(Buffer.from([0, 0x3a]))
    expect(relay.translateInput('1:120:40:')).toEqual(Buffer.concat([Buffer.from([4]), Buffer.from('{"Width":120,"Height":40}')]))
  })
  it('drops anything else, a bad size and an oversized frame', () => {
    expect(relay.translateInput('2')).toBeNull()
    expect(relay.translateInput('0:nolen')).toBeNull()
    expect(relay.translateInput('1:0:40:')).toBeNull()
    expect(relay.translateInput('1:abc:40:')).toBeNull()
    expect(relay.translateInput(`0:9:${'x'.repeat(70_000)}`)).toBeNull()
  })
})

describe('statusMessage and upstream', () => {
  it('reads the status channel', () => {
    expect(relay.statusMessage(Buffer.from('{"status":"Success"}'))).toBeNull()
    expect(relay.statusMessage(Buffer.from('{"status":"Failure","message":"command terminated with exit code 127"}'))).toBe('command terminated with exit code 127')
    expect(relay.statusMessage(Buffer.from('{"status":"Failure"}'))).toBe('command failed')
    expect(relay.statusMessage(Buffer.from('nope'))).toBe('command failed')
  })
  it('dials the pinned address under the original TLS name, the token as a bearer', () => {
    const c = conn()
    expect(relay.upstreamUrl(c)).toBe(`wss://k8s.lab:6443${c.path}`)
    expect(relay.upstreamUrl({ ...c, endpoint: { ip: ['fd00', '', '1'].join(':'), port: 443 } })).toBe(`wss://[fd00::1]:443${c.path}`)
    const o = relay.upstreamOptions({ ...c, caData: 'CA-PEM' })
    expect(o.headers).toEqual({ Authorization: 'Bearer tok' })
    expect(o.followRedirects).toBe(false)
    expect(typeof o.createConnection).toBe('function')
    const certOpts = relay.upstreamOptions({ ...c, token: undefined, certData: 'C', keyData: 'K', insecure: true, caData: 'CA' })
    expect(certOpts.headers).toEqual({})
  })
})

describe('handleK8sExec', () => {
  it('relays both ways, counts the bytes and reports the end once', async () => {
    const { client, upstream, report, connect } = await open()
    expect(connect.mock.calls[0][1]).toEqual(['v4.channel.k8s.io'])
    client.emit('message', Buffer.from('0:3:ls\r'))
    client.emit('message', '1:80:24:')
    expect(upstream.sent.map(s => s.data[0])).toEqual([0, 4])
    upstream.emit('message', Buffer.from([1, ...Buffer.from('bin etc')]))
    upstream.emit('message', Buffer.from([2, ...Buffer.from('!')]))
    upstream.emit('message', Buffer.alloc(0))
    expect(client.sent.map(s => s.data.toString())).toEqual(['bin etc', '!'])
    upstream.emit('message', Buffer.from([3, ...Buffer.from('{"status":"Success"}')]))
    expect(client.closed).toEqual({ code: 1000, reason: 'Session ended' })
    upstream.emit('close')
    await new Promise(r => setImmediate(r))
    expect(report).toHaveBeenCalledTimes(1)
    expect(report.mock.calls[0][0]).toBe('audit-u1')
    expect(report.mock.calls[0][1]).toMatchObject({ reason: 'cluster', bytesIn: 3, bytesOut: 8 })
    expect(relay.active.size).toBe(0)
  })
  it('shows a failed status in the terminal before closing', async () => {
    const { client, upstream } = await open()
    upstream.emit('message', Buffer.from([3, ...Buffer.from('{"status":"Failure","message":"exec: \\"bash\\": not found"}')]))
    expect(client.sent[0].data.toString()).toContain('exec: "bash": not found')
    expect(client.closed?.reason).toBe('Command failed')
  })
  it('ignores input before the upstream is open, and ends on a client close', async () => {
    const { client, upstream, report } = await open()
    upstream.readyState = 0
    client.emit('message', '0:1:x')
    expect(upstream.sent).toHaveLength(0)
    client.emit('close')
    await new Promise(r => setImmediate(r))
    expect(upstream.terminated).toBe(true)
    expect(report.mock.calls[0][1].reason).toBe('client')
  })
  it('closes on a refusal of the API server or a connection error', async () => {
    let s = await open()
    s.upstream.emit('unexpected-response', {}, { statusCode: 403 })
    expect(s.client.closed).toEqual({ code: 4003, reason: 'Forbidden by the cluster' })
    s = await open()
    s.upstream.emit('unexpected-response', {}, { statusCode: 500 })
    expect(s.client.closed?.reason).toBe('Cluster answered HTTP 500')
    s = await open()
    s.upstream.emit('error', new Error('ECONNRESET'))
    await new Promise(r => setImmediate(r))
    expect(s.client.closed?.code).toBe(4003)
    expect(s.report.mock.calls[0][1].reason).toBe('error')
  })
  it('limits sessions per user and in all, and reports the refusal', async () => {
    for (let i = 0; i < relay.MAX_PER_USER; i++) await open()
    const sixth = await open()
    expect(sixth.client.closed).toEqual({ code: 4008, reason: 'Too many terminal sessions for this user' })
    expect(sixth.connect).not.toHaveBeenCalled()
    await new Promise(r => setImmediate(r))
    expect(sixth.report.mock.calls[0][1]).toMatchObject({ reason: 'refused' })
    relay.active.clear()
    for (let i = 0; i < relay.MAX_TOTAL; i++) await open(conn(`user${i}`))
    const over = await open(conn('another'))
    expect(over.client.closed).toEqual({ code: 4008, reason: 'Too many terminal sessions' })
  })
  it('opens nothing for a browser that left while the session was fetched, and reports it', async () => {
    const client = new FakeSocket()
    const report = vi.fn().mockResolvedValue(undefined)
    const connect = vi.fn()
    await relay.handleK8sExec(client, 'sess', {
      consume: async () => { client.readyState = 3; client.emit('close'); return conn() },
      report, connect, log: { error: () => {} },
    })
    expect(connect).not.toHaveBeenCalled()
    expect(report.mock.calls[0][1]).toMatchObject({ reason: 'client', durationMs: 0 })
    expect(relay.active.size).toBe(0)
    const gone = new FakeSocket()
    gone.readyState = 3
    await relay.handleK8sExec(gone, 'sess', { consume: async () => conn(), report, connect, log: { error: () => {} } })
    expect(connect).not.toHaveBeenCalled()
  })
  it('refuses an unknown session and a consume failure', async () => {
    const client = new FakeSocket()
    await relay.handleK8sExec(client, 'x', { consume: async () => null, report: vi.fn(), log: { error: () => {} } })
    expect(client.closed).toEqual({ code: 4001, reason: 'Session not found or expired' })
    const client2 = new FakeSocket()
    await relay.handleK8sExec(client2, 'x', { consume: async () => { throw new Error('down') }, report: vi.fn(), log: { error: () => {} } })
    expect(client2.closed).toEqual({ code: 4004, reason: 'Internal error' })
  })
  it('closes after 30 minutes without traffic and after 8 hours in all', async () => {
    vi.useFakeTimers()
    let s = await open()
    vi.advanceTimersByTime(relay.IDLE_MS - 1000)
    s.client.emit('message', '0:1:x')
    vi.advanceTimersByTime(2000)
    expect(s.client.closed).toBeNull()
    vi.advanceTimersByTime(relay.IDLE_MS)
    expect(s.client.closed).toEqual({ code: 4010, reason: 'Closed after 30 minutes without activity' })
    relay.active.clear()
    s = await open()
    for (let t = 0; t < relay.MAX_DURATION_MS; t += 20 * 60 * 1000) {
      s.upstream.emit('message', Buffer.from([1, 0x41]))
      vi.advanceTimersByTime(20 * 60 * 1000)
    }
    expect(s.client.closed).toEqual({ code: 4011, reason: 'Closed after 8 hours' })
  })
})

describe('handleK8sExec and the rights check (roadmap#298)', () => {
  it('has the grant watched, closes with 4012 when the rights go, and reports the cause', async () => {
    const client = new FakeSocket()
    const upstream = new FakeSocket()
    const report = vi.fn().mockResolvedValue(undefined)
    let close: ((cause: string, message: string) => void) | undefined
    const unwatch = vi.fn()
    const watch = vi.fn((_grant: unknown, fn: typeof close) => { close = fn; return unwatch })
    const grant = { id: 'g1', userId: 'u1' }
    await relay.handleK8sExec(client, 'sess', { consume: async () => ({ ...conn(), grant }), report, connect: () => upstream, watch, log: { error: () => {} } })
    expect(watch).toHaveBeenCalledWith(grant, expect.any(Function))
    close?.('pod_access_disabled', 'Access withdrawn: the pod terminal was turned off')
    expect(client.closed).toEqual({ code: 4012, reason: 'Access withdrawn: the pod terminal was turned off' })
    expect(upstream.terminated).toBe(true)
    expect(unwatch).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledTimes(1)
    expect(report.mock.calls[0][1]).toMatchObject({ reason: 'revoked', cause: 'pod_access_disabled' })
  })

  it('stops watching when the terminal ends by itself', async () => {
    const client = new FakeSocket()
    const unwatch = vi.fn()
    await relay.handleK8sExec(client, 'sess', { consume: async () => conn(), report: vi.fn().mockResolvedValue(undefined), connect: () => new FakeSocket(), watch: () => unwatch, log: { error: () => {} } })
    client.emit('close')
    expect(unwatch).toHaveBeenCalledTimes(1)
  })
})
