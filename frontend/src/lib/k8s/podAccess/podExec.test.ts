import { describe, it, expect, vi, beforeEach } from 'vitest'

const { FakeWs } = vi.hoisted(() => {
  const { EventEmitter } = require('node:events')
  class FakeWs extends EventEmitter {
    static readonly instances: FakeWs[] = []
    static get last(): FakeWs { return FakeWs.instances.at(-1)! }
    url: string
    protocols: string[]
    opts: any
    terminated = false
    constructor(url: string, protocols: string[], opts: any) {
      super()
      this.url = url
      this.protocols = protocols
      this.opts = opts
      FakeWs.instances.push(this)
    }
    terminate() { this.terminated = true }
  }
  return { FakeWs }
})
vi.mock('ws', () => ({ default: FakeWs }))

import { exitCodeOf, runInPod } from './podExec'

const tokenCred: any = { apiServerUrl: 'https://10.42.0.85:6443/', credentialType: 'token', credential: 'tok', insecureSkipTlsVerify: false, contextName: 'x' }
const target = { namespace: 'web', pod: 'shop', container: 'app' }
const frame = (channel: number, text: string) => Buffer.concat([Buffer.from([channel]), Buffer.from(text)])

beforeEach(() => { vi.useRealTimers() })

describe('exitCodeOf', () => {
  it('reads success, a non-zero exit code and a refusal', () => {
    expect(exitCodeOf({ status: 'Success' })).toEqual({ code: 0 })
    expect(exitCodeOf({ status: 'Failure', reason: 'NonZeroExitCode', details: { causes: [{ reason: 'ExitCode', message: '3' }] } })).toEqual({ code: 3 })
    expect(exitCodeOf({ status: 'Failure', message: 'exec: "sh": executable file not found' })).toEqual({ code: -1, failure: 'exec: "sh": executable file not found' })
    expect(exitCodeOf(null)).toEqual({ code: -1, failure: 'exec failed' })
  })
})

describe('runInPod', () => {
  it('connects with the bearer token to the exec path and collects stdout, stderr and the status', async () => {
    const p = runInPod(tokenCred, target, ['ls', '/'], { maxBytes: 100 })
    const ws = FakeWs.last
    expect(ws.url).toBe('wss://10.42.0.85:6443/api/v1/namespaces/web/pods/shop/exec?container=app&stdout=true&stderr=true&command=ls&command=%2F')
    expect(ws.protocols).toEqual(['v4.channel.k8s.io'])
    expect(ws.opts.headers).toEqual({ Authorization: 'Bearer tok' })
    expect(ws.opts.agent).toBeDefined()
    ws.emit('message', frame(1, 'bin\n'))
    ws.emit('message', frame(1, 'etc\n'))
    ws.emit('message', frame(2, 'warning'))
    ws.emit('message', Buffer.alloc(0))
    ws.emit('message', frame(3, '{"status":"Success"}'))
    ws.emit('close')
    const o = await p
    expect(o).toEqual({ stdout: Buffer.from('bin\netc\n'), stderr: 'warning', exitCode: 0, truncated: false })
    expect(ws.terminated).toBe(true)
  })
  it('stops at maxBytes and says so', async () => {
    const p = runInPod(tokenCred, target, ['cat', '/big'], { maxBytes: 4 })
    FakeWs.last.emit('message', frame(1, 'abcdefgh'))
    const o = await p
    expect(o.stdout.toString()).toBe('abcd')
    expect(o.truncated).toBe(true)
  })
  it('turns a refusal, a guard error, a broken status and a timeout into failures', async () => {
    let p = runInPod(tokenCred, target, ['x'], { maxBytes: 4 })
    FakeWs.last.emit('unexpected-response', {}, { statusCode: 403 })
    expect((await p).failure).toBe('forbidden')
    p = runInPod(tokenCred, target, ['x'], { maxBytes: 4 })
    FakeWs.last.emit('unexpected-response', {}, { statusCode: 400 })
    expect((await p).failure).toBe('HTTP 400')
    p = runInPod(tokenCred, target, ['x'], { maxBytes: 4 })
    FakeWs.last.emit('error', new Error('SSRF guard: refusing to dial'))
    expect((await p).failure).toBe('blocked')
    p = runInPod(tokenCred, target, ['x'], { maxBytes: 4 })
    FakeWs.last.emit('error', new Error('ECONNREFUSED'))
    expect((await p).failure).toBe('unreachable')
    p = runInPod(tokenCred, target, ['x'], { maxBytes: 4 })
    FakeWs.last.emit('message', frame(3, 'not json'))
    FakeWs.last.emit('close')
    expect(await p).toMatchObject({ exitCode: -1, failure: 'exec failed' })
    vi.useFakeTimers()
    p = runInPod(tokenCred, target, ['x'], { maxBytes: 4, timeoutMs: 50 })
    vi.advanceTimersByTime(60)
    expect((await p).failure).toBe('timeout')
  })
  it('uses the client certificate instead of a token', async () => {
    const certCred = { ...tokenCred, credentialType: 'client_cert', credential: '-----BEGIN CERTIFICATE-----\nA\n-----END CERTIFICATE-----\n-----BEGIN EC PRIVATE KEY-----\nB\n-----END EC PRIVATE KEY-----\n' }
    const p = runInPod(certCred, target, ['x'], { maxBytes: 4 })
    expect(FakeWs.last.opts.headers).toEqual({})
    FakeWs.last.emit('close')
    await p
  })
})
